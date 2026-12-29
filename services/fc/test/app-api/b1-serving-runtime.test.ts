import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import * as runtime from '../../src/lib/app-api/b1-serving-runtime.js';
import { servingFixture } from './scoped-fc-fixture.js';
import { installOriginEnv } from '../fixtures/apps-origin-auth/config.js';

test('publication requires current and verified FC plus an independent immutable release and receipt', async t => {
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
  const read = runtime.createB1Readback(async (name, args) => {
    assert.equal(name, 'app_api_b1_serving');
    assert.deepEqual(args, { p_app: appId, p_environment: appEnvironmentId, p_gateway: gatewayEnvironmentId });
    return row;
  }, { ...env, ALIYUN_ACCOUNT_ID: '123' });
  const live = () => read(scope);
  assert.deepEqual(await live(), { ...callerLive, upstreamOrigin, artifact: ['8', digest, null, gitSha] });
  row.deployment.verifiedId = randomUUID();
  await assert.rejects(live(), /unavailable/);
  row.deployment.verifiedId = id;
  row.operation.source.commitSha = 'e'.repeat(40);
  await assert.rejects(live(), /unavailable/);
  row.operation.source.commitSha = gitSha;
  row.account = '456';
  await assert.rejects(live(), /unavailable/);
  row.account = '123';
  row.triggerId = 'trigger-2';
  await assert.rejects(live(), /unavailable/);
  row.triggerId = 'trigger-1';
  drift();
  await assert.rejects(live(), /unavailable/);
});
