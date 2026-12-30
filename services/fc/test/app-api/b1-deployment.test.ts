import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { installOriginEnv } from '../fixtures/apps-origin-auth/config.js';
import { deployment } from './b1-deployment-fixture.js';

test('B2 sealed and recovered writes use the exact audited object and return only non-secret receipt fields', async t => {
  t.after(installOriginEnv());
  for (const recover of [false, true]) {
    const f = deployment(recover, recover);
    const operation = await f.prepare();
    assert.ok(operation);
    f.input.b1Deployment = operation.source;
    const result = await f.release();
    assert.equal(f.writes.length, 1);
    assert.equal(f.reads(), 3);
    assert.equal(f.writes[0].TEAMCLU_INTERNAL_API_ATTEMPT_ID, f.target.attemptId);
    assert.deepEqual(operation.gateway(result.deploymentEvidence, f.writes[0], f.deps.env), {
      identityDigest: f.row.identityDigest, releaseId: f.releaseData.releaseId,
      recovery: f.releaseData.recovery, receipt: result.deploymentEvidence,
    });
    assert.throws(() => operation.gateway(result.deploymentEvidence, {...f.writes[0], TEAMCLU_INTERNAL_API_GATEWAYS:'{}'}, f.deps.env));
  }
});

test('claim recheck rejects different config or manifest, and blocks a post-prepare identity change before dispatch', async t => {
  t.after(installOriginEnv());
  const config = deployment();
  config.row.configRef = '3'.repeat(64);
  await assert.rejects(config.prepare());
  const wrongRelease = deployment();
  wrongRelease.row.releaseId = randomUUID();
  await assert.rejects(wrongRelease.prepare());
  const release = deployment();
  release.row.manifest.artifact.versionId = 'other';
  await assert.rejects(release.prepare());
  const f = deployment();
  const op = await f.prepare();
  f.input.b1Deployment = op!.source;
  f.archive.check = (_, __, checksum) => {
    f.row.identityDigest = 'sha256:' + '7'.repeat(64);
    return checksum;
  };
  await assert.rejects(f.release(), {providerOutcome: 'not_written'});
  assert.equal(f.writes.length, 0);
});

test('only explicit zero enrollment can skip the scoped write guard', async () => {
  const f = deployment();
  f.row.callers = [];
  await assert.rejects(f.prepare());
  f.row.identityDigest = null;
  assert.equal(await f.prepare(), undefined);
});
