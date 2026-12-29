import { legacyCallerMode } from './caller-mode-fixture.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callerCredentialKind, sealedCallerCandidates } from '../../src/lib/app-api/caller-credentials.js';
import { finishStageOneDeployment, readStageOneDeploymentEnrollment } from '../../src/lib/app-api/deploy-receipt.js';
import { compileKongRoute } from '../../src/lib/app-api/kong-route-spec.js';
import { appJwtSigningKey } from '../../src/lib/app-api/runtime-types.js';
import { encryptionKey, fixture, id } from './catalog-access-fixture.js';

test('Basic credentials and the compiled ACL cannot distinguish two attempts with one enrollment', async t => {
  encryptionKey(t);
  const gatewayEnvironmentId = id(3), appId = id(1), targetAppId = id(2);
  const caller = {
    id: id(6), username: 'app-' + id(6), revision: 1,
    secretKind: callerCredentialKind(gatewayEnvironmentId, appId),
    ciphertext: (await sealedCallerCandidates({ from: legacyCallerMode }, gatewayEnvironmentId, [appId]))[appId],
  };
  const receipts = [];
  const admin = {
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === 'app_api_default_deploy_enrollment') {
        assert.deepEqual(args, { p_environment_id: gatewayEnvironmentId, p_app_id: appId });
        return { data: { caller, signingKey: null }, error: null };
      }
      assert.equal(name, 'app_api_stage_one_finalize_deploy');
      receipts.push(args);
      return { data: true, error: null };
    },
  };
  async function deploy(n: number) {
    const environmentId = gatewayEnvironmentId;
    const buildRevision = String(n).repeat(40);
    const revision = 'sha256:' + String(n).repeat(64);
    const enrollment = await readStageOneDeploymentEnrollment(
      admin, { environmentId, defaultAccess: true }, appId, revision, buildRevision,
    );
    assert.ok(enrollment?.caller);
    await finishStageOneDeployment(admin, {
      environmentId, appId, userId: id(4), operationId: id(10 + n), attemptId: id(20 + n),
      token: id(30 + n), functionName: 'caller', buildRevision,
    }, enrollment, {
      functionId: 'synthetic', deployMarker: String(n).repeat(32),
      artifactKind: 'fc-zip-checksum', artifactIdentity: String(n).repeat(10),
    }, { deployed_revision: revision }, async () => assert.fail('unexpected readback'));
    return enrollment.env;
  }
  const old = await deploy(1);
  const current = await deploy(2);
  assert.deepEqual(receipts.map(r => r.p_attempt_id), [id(21), id(22)]);
  assert.notEqual(old.TEAMCLU_INTERNAL_API_DEPLOY_REVISION, current.TEAMCLU_INTERNAL_API_DEPLOY_REVISION);
  assert.deepEqual(receipts[0].p_caller, receipts[1].p_caller);
  assert.equal(current.TEAMCLU_INTERNAL_API_USERNAME, caller.username);
  assert.ok(current.TEAMCLU_INTERNAL_API_PASSWORD);
  assert.equal(old.TEAMCLU_INTERNAL_API_USERNAME, current.TEAMCLU_INTERNAL_API_USERNAME);
  assert.ok(old.TEAMCLU_INTERNAL_API_PASSWORD === current.TEAMCLU_INTERNAL_API_PASSWORD);

  const providerAttempt = id(40);
  const { plugins } = compileKongRoute({
    environmentId: gatewayEnvironmentId, teamId: id(7), targetAppId, callerAppIds: [appId],
    gatewayHost: 'gateway.example.invalid', upstreamOrigin: 'https://provider.example.invalid',
    method: 'GET', path: '/internal/api/v1/items', ...appJwtSigningKey(targetAppId),
    fcOriginAuth: true, attemptId: providerAttempt,
  });
  assert.ok(plugins.some(p => p.name === 'basic-auth' && p.enabled));
  assert.deepEqual(plugins.find(p => p.name === 'acl')?.config.allow, ['app-' + appId]);
  // The attempt in the origin plugin belongs to the provider.
  assert.deepEqual(plugins.find(p => p.name === 'teamclu-fc-origin')?.config, {
    environmentId: gatewayEnvironmentId, targetAppId, originHost: 'provider.example.invalid',
    attemptId: providerAttempt,
  });
});

test('reserved invoke rejects requests before privileged RPC or outbound fetch', async t => {
  const outbound = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('unexpected network request');
  });
  const { request, calls, privileged } = fixture();
  const path = 'access/' + id(5) + '/invoke';
  for (const [method, suffix, body, actor] of [
    ['POST', '', undefined, 'owner'],
    ['POST', '', { confirmed: true, attemptId: id(22) }, 'owner'],
    ['POST', '', { confirmed: true, attemptId: id(21) }, 'owner'],
    ['POST', '', { url: 'https://example.invalid', headers: { Host: 'example.invalid' }, body: {} }, 'owner'],
    ['POST', '?url=https://example.invalid', {}, 'owner'],
    ['POST', '', {}, 'agent'],
    ['GET', '', undefined, 'owner'],
  ] as const) {
    const response = await request(path + suffix, method, body, actor);
    assert.equal(response.status, 404);
  }
  assert.equal(privileged(), 0);
  assert.deepEqual(calls, []);
  assert.equal(outbound.mock.callCount(), 0);
});

test('A2 fixed binding reaches the internal deployment receipt without exposing a candidate to clients', async t => {
  encryptionKey(t);
  const environmentId = id(3), appId = id(1), appEnvironmentId = id(8);
  const db = { from(table: string) {
    if (table === 'app_secret_mode') return {
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { enabled: true } }) }) }),
    };
    assert.equal(table, 'app_environment_migrations');
    return { select: () => ({ in: async () => ({ data: [{ app_id: appId, initial_environment_id: appEnvironmentId }] }) }) };
  } };
  const [first, retry] = await Promise.all([1, 2].map(() => sealedCallerCandidates(db, environmentId, [appId])));
  assert.ok(first[appId].startsWith('v2:') && first[appId] !== retry[appId]);
  const candidate = JSON.parse(first[appId].slice(3));
  assert.equal(candidate.appEnvironmentId, appEnvironmentId);
  const caller = { ...candidate, id: id(6), username: 'app-' + id(6), revision: 1, encryptionVersion: 2,
    secretKind: callerCredentialKind(environmentId, appId) };
  const deploy = patch => readStageOneDeploymentEnrollment({
    rpc: async () => ({ data: { caller: { ...caller, ...patch }, signingKey: null }, error: null }),
  }, { environmentId, defaultAccess: true }, appId, 'revision', 'build');
  const enrollment = await deploy({});
  assert.ok(enrollment?.caller && enrollment.env.TEAMCLU_INTERNAL_API_PASSWORD.length === 43);
  assert.equal(enrollment.caller.secretId, candidate.secretId);
  assert.equal(enrollment.caller.appEnvironmentId, appEnvironmentId);
  assert.ok(!('ciphertext' in enrollment.caller));
  await assert.rejects(deploy({ secretId: id(9) }));
  await assert.rejects(deploy({ appEnvironmentId: environmentId }));
  assert.deepEqual(await sealedCallerCandidates(db, environmentId, [id(2)]), {});
});
