import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { makeFcOps } from '../../src/lib/app-platform/aliyun/fc.js';
import { verifiedResources } from '../../src/lib/app-environments/resources.js';
import { finalizeDeploy, type FinalizeDeps, type FinalizeInput } from '../../src/lib/provisioning/app-deploy.js';
import { installOriginEnv } from '../fixtures/apps-origin-auth/config.js';
import { scopedObserverFixture } from './scoped-observer-fixture.js';

function setup(provider = false, update = false, revoke = false) {
  const { attempt, env, callerLive, targetLive } = scopedObserverFixture();
  const { teamId, caller: binding, gatewayHost } = attempt;
  const attemptId = provider ? attempt.targetDeploymentId : attempt.callerDeploymentId;
  const { appId, appEnvironmentId: environmentId } = provider ? attempt.target : binding;
  const code = 'e-k7m2q9vx4n8p',
    orgId = randomUUID();
  const app = {
    id: appId,
    org_id: orgId,
    slug: 'demo',
    app_code: 'a-k7m2q9vx4n8p',
    infra_profile: null,
    function_naming_mode: 'environment_code' as const,
    fc_function_name: code,
    fc_region: 'cn-hangzhou',
    oss_bucket: null,
  };
  const resources = verifiedResources(
    { appId, environmentId, mode: 'active' },
    attemptId,
    {
      app,
      environmentId,
      code,
      initial: false,
      generation: provider ? 7 : 8,
      bindings: [],
      currentDeploymentId: null,
    },
    { ALIYUN_ACCOUNT_ID: '123', APPS_REGION: app.fc_region, APPS_OSS_BUCKET: 'archive' },
    undefined,
    {
      appId,
      environmentId,
      attemptId,
      operationId: randomUUID(),
      generation: provider ? '7' : '8',
      token: 'test',
    },
  );
  const releaseBucket = 'sealed-archive';
  const releaseKey = `app-releases/${appId}/${attemptId}/${'e'.repeat(64)}/code.zip`;
  const digest = (provider ? attempt.targetArtifact : attempt.callerArtifact)[1]!;
  const target = {
    teamId,
    appId,
    appEnvironmentId: environmentId,
    attemptId,
    revision: digest,
    sealedArchive: { locator: `oss://${releaseBucket}/${releaseKey}`, digest },
    generation: provider ? '7' : '8',
    artifactKey: resources.artifactKey,
    image: null,
    gitCommitSha: null,
  };
  const material = {
    target: structuredClone(target),
    callers: provider ? [] : [{ binding, secret: attempt.callerSecret, targets: [gatewayHost] }],
    providers: provider ? [{ binding: attempt.target, key: attempt.targetPublicKey }] : [],
  };
  const events: string[] = [];
  const writes: Record<string, string>[] = [];
  if (update) resources.functionId = 'fn';
  let body: any = update ? { layers: [] } : undefined;
  const ops = makeFcOps(
    {
      async getFunction() {
        if (!body) throw { statusCode: 404 };
        return {
          body: {
            ...body,
            functionId: 'fn',
            functionName: code,
            functionArn: 'acs:fc:' + resources.region + ':' + resources.account + ':functions/' + code,
            state: 'Active',
            lastUpdateStatus: 'Successful',
            codeChecksum: '1234567890',
            layers: body.layers.map((arn: string) => ({ arn })),
          },
        };
      },
      async updateFunctionWithOptions(_: string, request: any) {
        events.push('update');
        assert.equal(request.body.code.ossBucketName, releaseBucket);
        assert.equal(request.body.code.ossObjectName, releaseKey);
        body = request.body;
        writes.push(body.environmentVariables);
      },
      async createFunctionWithOptions(request: any) {
        events.push('write');
        assert.equal(request.body.code.ossBucketName, releaseBucket);
        assert.equal(request.body.code.ossObjectName, releaseKey);
        body = request.body;
        writes.push(body.environmentVariables);
      },
    },
    {
      bucket: resources.artifactBucket,
      releaseBucket,
      role: 'fixture-role',
      region: app.fc_region,
      async readArchiveChecksum(key, _, bucket) {
        assert.equal(bucket, releaseBucket);
        assert.equal(key, releaseKey);
        if (revoke) {
          events.push('revoke');
          material.callers[0].secret.revoked_at = 'now';
        }
        return '1234567890';
      },
    },
  );
  const deps: FinalizeDeps = {
    env,
    scopedDeployment: {
      target,
      read: async () => {
        events.push('read');
        return material;
      },
    },
    fcOps: {
      ensureFunction: ops.ensureFunction.bind(ops),
      ensureScopedFunction: ops.ensureScopedFunction,
      ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
      ensureCustomDomain: async (_, domain) => 'http://' + domain,
      readHttpTriggerId: async () => 'trigger',
    },
  };
  const input: FinalizeInput = {
    appId,
    orgId,
    slug: app.slug,
    appType: 'static_web',
    functionNamingMode: 'environment_code',
    environmentCode: code,
    resources,
    deploymentEnvironmentId: environmentId,
    fcFunctionName: code,
    ossObjectName: releaseKey,
    ossBucketName: releaseBucket,
    requireConfirmedDeployment: true,
    declaration: {
      build: { kind: 'node', output: 'dist' },
      start: {
        port: 8000,
        fcRuntime: 'custom.debian10',
        command: ['/opt/nodejs20/bin/node'],
        args: ['server/index.mjs'],
        layers: ['Nodejs20:3'],
      },
    },
    verifyRuntimeSecrets: async () => {
      events.push('verify');
    },
  };
  return {
    deps,
    input,
    events,
    writes,
    material,
    target,
    callerLive,
    targetLive,
    release: () => finalizeDeploy(deps, input),
  };
}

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

test('scoped ZIP requires the claimed sealed locator and digest through dispatch', async (t) => {
  t.after(installOriginEnv());
  for (const change of [
    (f) => { f.input.ossObjectName = f.input.resources!.artifactKey!; },
    (f) => { f.input.ossBucketName = f.input.resources!.artifactBucket; },
    (f) => { f.input.ossObjectName = f.input.ossObjectName.replace('e'.repeat(64), 'a'.repeat(64)); },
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
