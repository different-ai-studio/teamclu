import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { createApp } from '../../src/app.js';
import { readStageOneManagementConfig } from '../../src/lib/app-api/stage-one.js';

const environmentId = '84e6a790-f9ff-47e5-926b-a7c977bd0b37';
const appId = '2599f935-4f70-4090-9a2a-71fa42362699';
const teamId = '00000000-0000-4000-8000-000000000003';
const settings = { APP_API_STAGE_ONE_ENABLED: 'true', APP_API_GATEWAY_ENVIRONMENT_ID: environmentId,
  APP_API_KONG_MODE: 'registry', APP_API_KONG_TEAM_ALLOWLIST: teamId, APP_API_STAGE_ONE_APP_ALLOWLIST: appId };
const action = { environmentId, role: 'provider', action: 'acknowledge_guard_risk', expectedVersion: 1 };

function harness(mode = 'registry') {
  const calls: unknown[] = [];
  const submit = async (...args: unknown[]) => { calls.push(args); return { appId, environmentId, caller: null, provider: null }; };
  const app = createApp({
    stageOneManagement: readStageOneManagementConfig({ ...settings, APP_API_KONG_MODE: mode,
      APP_API_DIRECT_KONG_ENABLED: 'true',
      APP_API_DIRECT_KONG_ADMIN_ORIGIN: 'http://dev-apps-internal-kong-admin.teamclu-dev.svc.cluster.local:8001' }),
    createAuthRepository: () => ({}),
    createRepository: () => ({ getEnrollment: submit, enrollAppRole: submit, applyEnrollmentAction: submit }),
  });
  function request(path: string, body?: unknown, key = 'key', target = appId) {
    return app.request('/v1/apps/' + target + '/internal-api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer user', 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    });
  }
  return { request, calls };
}

test('OpenAPI and runtime agree on accepted role commands and uncacheable reads', async () => {
  const spec = parse(await readFile(new URL('../../../../docs/openapi/teamclu-api.v1.yaml', import.meta.url), 'utf8'));
  const { request } = harness();
  for (const [path, body] of [['caller', { environmentId }], ['provider', { environmentId }],
    ['enrollment/actions', { ...action, attemptId: appId }], ['enrollment', undefined]] as const) {
    const operation = spec.paths['/v1/apps/{appId}/internal-api/' + path]?.[body ? 'post' : 'get'];
    assert.ok(operation?.responses[body ? '202' : '200']);
    const result = await request(path + (body ? '' : '?environmentId=' + environmentId), body);
    assert.equal(result.status, body ? 202 : 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
  }
});

test('enrollment rejects forged identity, readiness and secret fields before storage', async () => {
  const { request, calls } = harness();
  for (const field of ['endpoint','teamId','host','keyId','privateKey','password','state','guardStatus','attemptId','role']) {
    assert.equal((await request('provider', { environmentId, [field]: 'x' })).status, 422);
  }
  assert.equal((await request('caller', { environmentId }, '')).status, 422);
  assert.equal((await request('caller', { environmentId: appId })).status, 422);
  assert.equal((await request('caller', { environmentId }, 'key', teamId)).status, 404);
  assert.equal((await request('enrollment?environmentId=' + environmentId + '&teamId=x')).status, 422);
  for (const body of [action, { ...action, attemptId: appId, role: 'caller' }, { ...action, action: 'retry', expectedVersion: 0 },
    { ...action, action: 'verify' }, { ...action, action: 'retry', attemptId: appId }]) {
    assert.equal((await request('enrollment/actions', body)).status, 422);
  }
  assert.deepEqual(calls, []);
});

test('registry scope never widens through missing or malformed configuration', async () => {
  assert.equal((await harness('static').request('caller', { environmentId })).status, 404);
  for (const field of ['APP_API_KONG_TEAM_ALLOWLIST','APP_API_STAGE_ONE_APP_ALLOWLIST']) {
    for (const invalid of [undefined, '', '*', teamId + ',' + teamId]) {
      assert.throws(() => readStageOneManagementConfig({ ...settings, [field]: invalid }));
    }
  }
  assert.throws(() => readStageOneManagementConfig({ ...settings, APP_API_KONG_MODE: 'other' }));
});

test('a configured environment defaults to registry without lists, explicit legacy scopes stay isolated', async () => {
  const env = { APP_API_GATEWAY_ENVIRONMENT_ID: environmentId, APP_API_DIRECT_KONG_ENABLED: 'true',
    APP_API_DIRECT_KONG_ADMIN_ORIGIN: 'http://dev-apps-internal-kong-admin.teamclu-dev.svc.cluster.local:8001' };
  assert.equal(readStageOneManagementConfig({}), null);
  for (const mode of [undefined, 'registry']) {
    assert.deepEqual(readStageOneManagementConfig({ ...env, APP_API_KONG_MODE: mode }), { environmentId, defaultAccess: true });
    assert.deepEqual(readStageOneManagementConfig({ ...env, APP_API_KONG_MODE: mode, APP_API_STAGE_ONE_ENABLED: 'false' }),
      { environmentId, defaultAccess: true, disabled: true });
  }
  assert.deepEqual(readStageOneManagementConfig({ ...env, APP_API_KONG_MODE: 'static' }), { environmentId });
  assert.throws(() => readStageOneManagementConfig({ ...env, APP_API_KONG_TEAM_ALLOWLIST: teamId }));
});

test('route contract distinguishes optional GET evidence from a pending PUT receipt', async () => {
  const spec = parse(await readFile(new URL('../../../../docs/openapi/teamclu-api.v1.yaml', import.meta.url), 'utf8'));
  const route = spec.components.schemas.StageOneRouteView;
  assert.equal(route.properties.effectiveCallerAppIds.items.format, 'uuid');
  assert.equal(route.properties.effectiveCallerAppIds.uniqueItems, true);
  assert.deepEqual(new Set(route.properties.preparationState.enum),
    new Set(['waiting_key','waiting_deploy','verifying','publishing','failed','suspended','partial','ready','disabled']));
  assert.ok(!route.required.includes('effectiveCallerAppIds'));
  assert.ok(!route.required.includes('preparationErrorCode'));
  assert.ok(route.properties.preparationErrorCode.enum.includes('caller_failed'));
  assert.ok(route.properties.preparationErrorCode.enum.includes('KEY_CAPACITY'));
  assert.ok(route.properties.preparationErrorCode.enum.includes(null));
  const put = spec.paths['/v1/apps/{appId}/internal-api/routes/{routeId}'].put;
  assert.equal(put.responses['200'].content['application/json'].schema.allOf[1].properties.state.const, 'pending');
});

test('retired static and registry configurations cannot prepare deployments or new grants', () => {
  for (const env of [settings, { ...settings, APP_API_KONG_MODE: 'static' },
    { APP_API_GATEWAY_ENVIRONMENT_ID: environmentId, APP_API_KONG_MODE: 'static' }]) {
    assert.equal(readStageOneManagementConfig(env)?.controllerUnavailable, true);
  }
});
