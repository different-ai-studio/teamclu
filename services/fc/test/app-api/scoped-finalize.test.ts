import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { installOriginEnv } from '../fixtures/apps-origin-auth/config.js';
import { setup } from './scoped-fc-fixture.js';


test('B1 writes the scoped caller after a fresh server read, with no credential in the result', async (t) => {
  t.after(installOriginEnv());
  const f = setup();
  const result = await f.release();
  assert.equal(result.providerOutcome, 'confirmed');
  assert.deepEqual(f.events, ['read', 'verify', 'read', 'write']);
  for (const [k, v] of Object.entries(f.callerLive.variables)) assert.equal(f.writes[0][k], v);
  assert.ok(!JSON.stringify(result).includes('TEAMCLU_INTERNAL_API'));
});

test('missing, misbound, legacy or changed credentials cannot reach FC', async (t) => {
  t.after(installOriginEnv());
  for (const change of [
    (f) => {
      f.deps.scopedDeployment!.read = async () => null;
    },
    (f) => {
      f.target.teamId = randomUUID();
    },
    (f) => {
      f.input.resources!.deploymentAttemptId = randomUUID();
    },
    (f) => {
      f.material.target.appId = randomUUID();
    },
    (f) => {
      f.material.target.appEnvironmentId = randomUUID();
    },
    (f) => {
      f.material.target.revision = 'a'.repeat(40);
    },
    (f) => {
      f.input.resources!.artifactKey = f.target.artifactKey = f.material.target.artifactKey = 'other/code.zip';
    },
    (f) => {
      f.material.callers[0].secret.encryption_version = 1;
    },
    (f) => {
      f.input.userEnv = { TEAMCLU_INTERNAL_API_GATEWAYS: 'untrusted' };
    },
    (f) => {
      f.input.platformAuthEnv = { TEAMCLU_INTERNAL_API_JWKS: 'legacy' };
    },
    (f) => {
      f.input.verifyRuntimeSecrets = async () => {
        f.material.callers[0].targets.push('e-' + 'a'.repeat(32) + '.gateway.test');
      };
    },
    (f) => {
      f.input.verifyRuntimeSecrets = async () => {
        f.material.callers[0].secret.revoked_at = 'now';
      };
    },
    (f) => {
      f.deps.scopedDeployment!.read = async () => {
        throw Error('sensitive');
      };
    },
  ] satisfies ((f: ReturnType<typeof setup>) => void)[]) {
    const f = setup();
    change(f);
    await assert.rejects(
      f.release(),
      (e: Error & { providerOutcome?: string }) =>
        e.providerOutcome === 'not_written' && !e.message.includes('sensitive'),
    );
    assert.equal(f.writes.length, 0);
  }
});

test('restored ZIP keeps the original scoped identity and rejects a drifting physical object', async (t) => {
  t.after(installOriginEnv());
  for (const drift of [false, true]) {
    const f = setup();
    f.input.ossObjectName = f.input.ossObjectName.replace(/[0-9a-f]{64}/, 'd'.repeat(64));
    if (drift) {
      f.fc.checksum = '456';
      await assert.rejects(f.release(), { providerOutcome: 'not_written', code: 'archive_unverified' });
      assert.ok(!f.events.includes('write'));
    } else {
      assert.equal((await f.release()).providerOutcome, 'confirmed');
      assert.equal(f.writes.length, 1);
    }
  }
});

test('sealed ZIP writes propagate direct parameter and permission denials without exposing the SDK error', async t => {
  t.after(installOriginEnv());
  for (const update of [false, true]) {
    for (const [statusCode, code] of [[400, 'InvalidArgument'], [403, 'AccessDenied']] as const) {
      const f = setup(false, update);
      f.fc.error = Object.assign(new Error('private'), {
        name: 'ClientError', statusCode, code, data: { Code: code, Message: 'Invalid args' },
      });
      await assert.rejects(f.release(), {
        providerOutcome: 'not_written', code: update ? 'function_update_rejected' : 'function_create_rejected',
      });
      assert.ok(f.events.includes(update ? 'update' : 'write'));
    }
  }
});

test('only an explicit SDK rejection of the submitted ZIP checksum proves no write', async (t) => {
  t.after(installOriginEnv());
  const message = "The code checksum '34044184860920542' calculated by server does not match client provided checksum '1234567890'";
  for (const update of [false, true]) {
    for (const [Message, name, rejected] of [
      [message, 'ClientError', true],
      [message, 'Error', false],
      [message + ' unrelated', 'ClientError', false],
      [message.replace('1234567890', '0'), 'ClientError', false],
      [message.replace('34044184860920542', '1234567890'), 'ClientError', false],
    ] as const) {
      const f = setup(false, update);
      f.fc.error = Object.assign(new Error('private'), {
        name, statusCode: 400, code: 'InvalidArgument', data: { Code: 'InvalidArgument', Message },
      });
      await assert.rejects(f.release(), rejected
        ? { providerOutcome: 'not_written', code: 'archive_unverified' }
        : { providerOutcome: 'unknown', code: 'provider_outcome_unknown' });
      assert.ok(f.events.includes(update ? 'update' : 'write'));
    }
  }
});

test('scoped ZIP requires the claimed sealed locator and digest through dispatch', async (t) => {
  t.after(installOriginEnv());
  for (const change of [
    (f) => { f.input.ossObjectName = f.input.resources!.artifactKey!; },
    (f) => { delete f.input.archiveEvidence; },
    (f) => { f.input.archiveEvidence!.digest = 'sha256:' + '0'.repeat(64); },
    (f) => { f.input.archiveEvidence!.locator = f.input.archiveEvidence!.locator.replace('archive/', 'wrong/'); },
    (f) => { f.input.ossObjectName = f.input.ossObjectName.replace(f.input.appId, randomUUID()); },
    (f) => {
      const evidence = f.input.archiveEvidence!;
      evidence.locator = evidence.locator.replace(/[0-9a-f]{64}/, 'c'.repeat(64));
    },
    (f) => {
      f.input.ossObjectName = f.input.ossObjectName.replace(f.target.attemptId, randomUUID());
    },
    (f) => { f.input.archiveEvidence!.versionId = 'null'; },
    (f) => { f.input.archiveEvidence!.size = 0; },
    (f) => { f.input.ossObjectName = f.input.ossObjectName.replace(/[0-9a-f]{64}/, 'A'.repeat(64)); },

    (f) => { f.input.ossBucketName = 'other-archive'; },
    (f) => {
      f.material.target.sealedArchive.digest = f.target.sealedArchive.digest = 'sha256:' + 'b'.repeat(64);
    },
    (f) => {
      Reflect.deleteProperty(f.material.target, 'sealedArchive');
      Reflect.deleteProperty(f.target, 'sealedArchive');
    },
    (f) => {
      f.input.verifyRuntimeSecrets = async () => {
        f.material.target.sealedArchive.locator += '.replaced';
      };
    },
  ] satisfies ((f: ReturnType<typeof setup>) => void)[]) {
    const f = setup();
    change(f);
    await assert.rejects(f.release(), { providerOutcome: 'not_written' });
    assert.equal(f.writes.length, 0);
  }
});

test('B1 provider receives only its public signing material', async (t) => {
  t.after(installOriginEnv());
  const f = setup(true);
  await f.release();
  assert.equal(f.writes[0].TEAMCLU_INTERNAL_API_GATEWAYS, f.targetLive.variables.TEAMCLU_INTERNAL_API_GATEWAYS);
  const stale = setup(true);
  const provider = stale.material.providers[0];
  provider.binding = { ...provider.binding, teamId: randomUUID() };
  await assert.rejects(stale.release(), { providerOutcome: 'not_written' });
  assert.equal(stale.writes.length, 0);
});

test('ordinary B1 ignores a forged dependency on finalize input', async (t) => {
  t.after(installOriginEnv());
  const f = setup();
  Object.assign(f.input, { scopedDeployment: f.deps.scopedDeployment });
  delete f.deps.scopedDeployment;
  await f.release();
  assert.deepEqual(f.events, ['verify', 'write']);
  assert.ok(!Object.keys(f.writes[0]).some((k) => k.startsWith('TEAMCLU_INTERNAL_API_')));
});

for (const update of [false, true]) {
  test('revocation during OSS checksum blocks FC ' + (update ? 'update' : 'create'), async (t) => {
    t.after(installOriginEnv());
    const f = setup(false, update, true);
    await assert.rejects(f.release(), { providerOutcome: 'not_written', code: 'app_runtime_identity_unverified' });
    assert.deepEqual(f.events, ['read', 'verify', 'revoke', 'read']);
    assert.equal(f.writes.length, 0);
  });
}

test('scoped deployments fail before dispatch on an adapter without a write guard', async (t) => {
  t.after(installOriginEnv());
  const f = setup();
  delete f.deps.fcOps.ensureScopedFunction;
  await assert.rejects(f.release(), { providerOutcome: 'not_written' });
  assert.equal(f.writes.length, 0);
});
