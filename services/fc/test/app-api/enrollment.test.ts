import { legacyCallerMode } from './caller-mode-fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../src/app.js';
import { makeStageOneManagementRepo } from '../../src/lib/supabase-repo/app-api-stage-one.js';
import { open } from '../../src/lib/provisioning/app-secrets.js';

const environmentId = '84e6a790-f9ff-47e5-926b-a7c977bd0b37';
const appId = '2599f935-4f70-4090-9a2a-71fa42362699';
const teamId = '00000000-0000-4000-8000-000000000003';
const userId = '00000000-0000-4000-8000-000000000004';
const role = { version: 1, revision: 1, deployedRevision: null, attemptId: null, state: 'waiting_deploy',
  riskCodes: [], errorCode: null, updatedAt: '2026-12-27T01:02:03Z' };
const view = { appId, environmentId, caller: { ...role, password: 'secret' }, provider: {
  ...role, appCode: 'a-123456789abc', guardStatus: 'unverified', thumbprint: 'a'.repeat(43), privateKey: 'secret' } };

function harness(data: any = view, code?: string, defaultAccess = false, disabled = false) {
  const calls: any[] = [];
  const app = createApp({
    stageOneManagement: defaultAccess ? { environmentId, defaultAccess, disabled } : { environmentId, teamAllowlist: new Set([teamId]), appAllowlist: new Set([appId]) },
    createAuthRepository: () => ({}),
    createRepository: () => makeStageOneManagementRepo({
      getCurrentUser: async () => ({ data: { user: { id: userId } } }),
      serviceRoleClient: async () => ({ from: legacyCallerMode,
        async rpc(name, args) {
          calls.push({ name, args });
          return { data, error: code ? { code, message: 'secret' } : null };
        },
      }),
    }),
  });
  const request = (path: string, body?: unknown, method = body ? 'POST' : 'GET') =>
    app.request('/v1/apps/' + appId + '/internal-api/' + path, {
      method, body: JSON.stringify(body),
      headers: { authorization: 'Bearer user', 'idempotency-key': 'enroll-' + path.split('/')[0], 'content-type': 'application/json' },
    });
  return { calls, request };
}

test('caller submits only a fresh sealed 32-byte candidate, provider submits no ciphertext, repeated submissions retain the key', async t => {
  const previous = process.env.APP_SECRETS_ENCRYPTION_KEY;
  process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
  t.after(() => { if (!previous) delete process.env.APP_SECRETS_ENCRYPTION_KEY; else process.env.APP_SECRETS_ENCRYPTION_KEY = previous; });
  const { calls, request } = harness();
  for (const path of ['caller','caller','provider']) {
    const response = await request(path, { environmentId });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { appId, environmentId, caller: role, provider: {
      ...role, guardStatus: 'unverified', thumbprint: view.provider.thumbprint, gatewayHost: 'a-123456789abc.qa-app-api.dev.teamclu.cn' } });
    const { name, args } = calls.at(-1);
    assert.equal(name, 'app_api_enroll_role');
    const { p_ciphertext, ...fields } = args;
    assert.deepEqual(fields, { p_caller_user_id: userId, p_environment_id: environmentId, p_app_id: appId, p_role: path,
      p_idempotency_key: 'enroll-' + path, p_team_allowlist: [teamId], p_provider_limit: 4 });
    if (path === 'provider') assert.equal(p_ciphertext, null);
    else assert.equal(Buffer.from(open('app_api_caller:' + environmentId + ':' + appId + ':v1', p_ciphertext), 'base64url').length, 32);
  }
  assert.notEqual(calls[0].args.p_ciphertext, calls[1].args.p_ciphertext);
});

test('RPC error details and malformed or mismatched enrollment receipts cannot escape', async () => {
  for (const [code, status] of [['PT403',403],['PT404',404],['PT409',409],['PT422',422],['other',503]]) {
    const result = await harness(view, String(code)).request('provider', { environmentId });
    assert.equal(result.status, status);
    assert.doesNotMatch(await result.text(), /secret/);
  }
  for (const invalid of [{ ...view, appId: teamId }, { ...view, caller: { ...role, errorCode: 'secret' } },
    { ...view, provider: { ...view.provider, guardStatus: 'verified' } }]) {
    assert.equal((await harness(invalid).request('enrollment?environmentId=' + environmentId)).status, 503);
  }
});

test('team scope reaches transactional route and enrollment management RPCs', async () => {
  const { calls, request } = harness();
  await request('enrollment?environmentId=' + environmentId);
  await request('enrollment/actions', { environmentId, expectedVersion: 1, role: 'provider', action: 'suspend' });
  await request('routes?environmentId=' + environmentId);
  await request('routes/' + userId, { environmentId, expectedVersion: 0, method: 'GET', path: '/internal/api/v1/items',
    enabled: false, callerAppIds: [] }, 'PUT');
  assert.deepEqual(calls.map(c => c.name), ['app_api_get_enrollment','app_api_enrollment_action','app_api_registry_list_routes','app_api_registry_put_route']);
  for (const { args } of calls) assert.deepEqual(args.p_team_allowlist, [teamId]);
});

test('default registry accepts scoped reads and recovery only, never manual issuance or external teams', async () => {
  const { calls, request } = harness(view, undefined, true);
  const retry = { environmentId, expectedVersion: 1, role: 'provider', action: 'retry' };
  for (const path of ['caller','provider']) assert.equal((await request(path, { environmentId })).status, 404);
  assert.equal((await request('enrollment/actions', { ...retry, teamId })).status, 422);
  assert.equal((await request('enrollment/actions', { ...retry, attemptId: undefined, extra: true, action: 'acknowledge_guard_risk' })).status, 422);
  assert.deepEqual(calls, []);
  assert.equal((await request('enrollment?environmentId=' + environmentId)).status, 200);
  assert.equal((await request('enrollment/actions', retry)).status, 202);
  assert.deepEqual(calls.map(c => c.name), ['app_api_default_get_enrollment', 'app_api_default_enrollment_action']);
  for (const { args } of calls) {
    assert.equal(args.p_caller_user_id, userId);
    assert.ok(!('p_team_allowlist' in args || 'p_ciphertext' in args));
  }
  const off = harness(view, undefined, true, true);
  assert.equal((await off.request('enrollment/actions', retry)).status, 403);
  assert.equal((await off.request('enrollment/actions', { ...retry, action: 'suspend' })).status, 202);
  assert.equal((await off.request('enrollment?environmentId=' + environmentId)).status, 200);
});
