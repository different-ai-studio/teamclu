import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { installOriginEnv } from '../fixtures/apps-origin-auth/config.js';
import { setup } from './scoped-fc-fixture.js';
import { prepareB1Deployment } from '../../src/lib/app-api/b1-deployment.js';

function deployment(recover = false, provider = false) {
  const f = setup(provider);
  delete f.deps.scopedDeployment;
  const { appId, appEnvironmentId, generation, attemptId, teamId } = f.target;
  const source = { appId, appEnvironmentId, bindingRevision: '2', branch: 'main', repositoryId: 'github:43',
    commitSha: 'a'.repeat(40), treeSha: 'b'.repeat(40) };
  f.input.gitCommitSha = source.commitSha;
  const artifact = f.input.archiveEvidence!;
  const digest = 'sha256:' + '1'.repeat(64);
  const manifest = { artifact, source, buildInputDigest: digest, declarationDigest: digest, migrationDigest: digest, configKeys: [] };
  const recovery = recover ? { ...artifact, locator: artifact.locator.replace(/[0-9a-f]{64}/, 'e'.repeat(64)), versionId: 'new' } : null;
  if (recovery) f.input.ossObjectName = recovery.locator.slice('oss://archive/'.length);
  const release = { manifest, releaseId: randomUUID(), recovery, configRef: '2'.repeat(64) };
  const fence = { appId, environmentId: appEnvironmentId, generation, attemptId, operationId: f.operationId, token: 'test' };
  const user = randomUUID();
  const requestHash = 'c'.repeat(64);
  const row = { teamId, releaseId: release.releaseId, manifest: structuredClone(manifest), manifestDigest: digest, configRef: release.configRef,
    callers: f.material.callers, providers: f.material.providers, identityDigest: 'sha256:' + 'd'.repeat(64) as string | null };
  let reads = 0;
  const db = { async rpc(name: string, args: object) {
    assert.equal(name, 'app_api_b1_deployment');
    assert.deepEqual(args, {p_user:user,p_request_hash:requestHash,p_fence:fence,p_release:release.releaseId,p_recovery:recovery});
    reads++;
    return { data: row, error: null };
  }};
  const prepare = () => prepareB1Deployment(db, user, Object.assign({ unrelated: true }, fence), requestHash, release, f.input.resources!);
  return { ...f, prepare, row, releaseData: release, reads: () => reads };
}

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
