import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setup } from './scoped-fc-fixture.js';
import { prepareB1Deployment } from '../../src/lib/app-api/b1-deployment.js';

export function deployment(recover = false, provider = false) {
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
  const prepare = (allowLegacy = true) => prepareB1Deployment(db, user, Object.assign({ unrelated: true }, fence), requestHash, release, f.input.resources!, allowLegacy);
  return { ...f, prepare, row, releaseData: release, reads: () => reads };
}
