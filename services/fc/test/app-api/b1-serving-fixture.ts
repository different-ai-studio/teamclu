import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { servingFixture } from './scoped-fc-fixture.js';
import { installOriginEnv } from '../fixtures/apps-origin-auth/config.js';

export function servingRow(t: TestContext) {
  const { scope, caller, callerLive, env, drift } = servingFixture(t);
  t.after(installOriginEnv());
  const { appId, appEnvironmentId, gatewayEnvironmentId } = scope;
  const { teamId, deploymentId: id, snapshotRevision: revision, receipt, callers, upstreamOrigin } = caller;
  const digest = caller.artifact[1]!;
  const releaseId = randomUUID(), gitSha = 'a'.repeat(40);
  const pin = { appId, appEnvironmentId, branch: 'main', repositoryId: 'github:43', commitSha: gitSha,
    bindingRevision: '1', treeSha: 'b'.repeat(40) };
  const row = {
    snapshot: { appId, appEnvironmentId, teamId, generation: '8', bindingRevision: '1', lifecycle: 'active',
      frozen: false, currentDeploymentId: id, revision },
    latestAttemptId: randomUUID(), deployment: { id, verifiedId: id, environmentId: appEnvironmentId,
      generation: '8', artifactDigest: digest, gitSha, configRef: null, releaseId },
    operation: { appId, appEnvironmentId, attemptId: id, generation: '8', source: pin, releaseId },
    material: { teamId, manifest: { source: { ...pin }, buildInputDigest: digest, declarationDigest: digest,
      migrationDigest: digest, configKeys: [], artifact: { kind: 'zip', digest, crc64: '457', versionId: 'v2', size: 10,
        locator: 'oss://archive/app-releases/' + appId + '/' + id + '/' + 'a'.repeat(64) + '/code.zip' } },
      manifestDigest: digest, configRef: null, callers, providers: [] },
    scopedBindings: [structuredClone(callers[0].binding)], receipt, version: null, recovery: null,
    initial: true, triggerId: 'trigger-1', account: '123', profile: null, upstreamOrigin, slug: 'demo', environmentCode: null,
    appCode: null, functionNamingMode: 'legacy', fcFunctionName: caller.target.fcFunctionName,
  };
  return { row, scope, callerLive, env, drift, id, digest, gitSha, upstreamOrigin };
}
