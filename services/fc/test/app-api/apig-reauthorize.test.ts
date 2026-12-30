import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';
import { createApp } from '../../src/app.js';
import { makeB1GrantRepo } from '../../src/lib/app-api/b1-runtime.js';

const appId = randomUUID(), environment = randomUUID(), user = randomUUID(), gateway = randomUUID();
const body = { requestId: randomUUID(), reservationId: randomUUID() };
const path = `/v1/apps/${appId}/environments/${environment}/internal-api/reauthorize`;
const identity = async () => ({ data: { user: { id: user } } });
const env = {
  APP_API_APIG_ADMISSION_ENABLED: 'true',
  APP_API_APIG_CONFIG: JSON.stringify({ gatewayEnvironmentId: gateway, instanceId: 'gw', httpApiId: 'api',
    environmentId: 'env', accountId: '123', region: 'cn-hangzhou', domainIds: {},
    privateSuffix: 'internal.example', privateDnsVerified: true, quotaVerified: true }),
};
function post(repo: object, data: unknown = body, url = path, bearer = true) {
  const app = createApp({ createAuthRepository: () => ({}), createRepository: () => repo });
  return app.request(url, { method: 'POST', headers: { 'content-type': 'application/json',
    ...(bearer ? { authorization: 'Bearer token' } : {}) }, body: JSON.stringify(data) });
}

test('OpenAPI requires explicit caller scope and the old reservation, without gateway selection', async () => {
  const spec = parse(await readFile(new URL('../../../../docs/openapi/teamclu-api.v1.yaml', import.meta.url), 'utf8'));
  const op = spec.paths['/v1/apps/{callerAppId}/environments/{callerAppEnvironmentId}/internal-api/reauthorize'].post;
  assert.deepEqual(op.security ?? spec.security, [{ bearerAuth: [] }]);
  assert.deepEqual(op.parameters.map(p => p.name), ['callerAppId', 'callerAppEnvironmentId']);
  const input = op.requestBody.content['application/json'].schema;
  assert.equal(input.additionalProperties, false);
  assert.deepEqual(input.required.sort(), ['requestId', 'reservationId']);
  const output = op.responses[202].content['application/json'].schema;
  assert.equal(output.additionalProperties, false);
  assert.deepEqual(Object.keys(output.properties).sort(), ['affectedEdges', 'requestId', 'status']);
});

test('each reauthorization attempt uses one verified, fenced RPC and returns only interruption metadata', async () => {
  for (const status of ['disabling', 'pending_deployment']) {
    const calls = [];
    const receipt = { requestId: body.requestId, status, affectedEdges: 3 };
    const repo = makeB1GrantRepo(identity, async (name, args) => {
      calls.push({ name, args });
      return { ...receipt, apiKey: 'private' };
    }, env);
    const response = await post(repo);
    assert.equal(response.status, 202);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), receipt);
    assert.deepEqual(calls, [{ name: 'app_api_apig_rotate', args: { p_user: user, p_app: appId,
      p_env: environment, p_gateway: gateway, p_request: body.requestId, p_reservation: body.reservationId } }]);
  }
});

test('invalid scopes, authority injection, unverified identities and closed admission never reach SQL', async () => {
  let calls = 0;
  const rpc = async () => { calls++; };
  const repo = makeB1GrantRepo(identity, rpc, env);
  assert.equal((await post(repo, body, path, false)).status, 401);
  assert.equal((await post(makeB1GrantRepo(async () => ({ error: 'invalid' }), rpc, env))).status, 401);
  for (const url of [path + '?gateway=1', path.replace(appId, 'bad'), path.replace(environment, 'default')]) {
    assert.equal((await post(repo, body, url)).status, 422);
  }
  for (const change of [{ requestId: 'bad' }, { reservationId: undefined }, { reservationId: 1 },
    { gatewayEnvironmentId: gateway }, { actorId: user }, { deploy: true }]) {
    assert.equal((await post(repo, { ...body, ...change })).status, 422);
  }
  for (const settings of [{ ...env, APP_API_APIG_ADMISSION_ENABLED: 'false' }, { APP_API_APIG_ADMISSION_ENABLED: 'true' }]) {
    assert.equal((await post(makeB1GrantRepo(identity, rpc, settings))).status, 503);
  }
  assert.equal(calls, 0);
});

test('caller authorization, stale reservations and malformed receipts fail without leaking diagnostics', async () => {
  for (const [code, status] of [['PT403', 403], ['PT404', 404], ['PT409', 409], ['PT422', 422], ['unknown', 503]]) {
    const response = await post(makeB1GrantRepo(identity, async () => { throw { code, message: 'private' }; }, env));
    assert.equal(response.status, status);
    assert.doesNotMatch(await response.text(), /private|Target environment/);
  }
  for (const change of [{ requestId: randomUUID() }, { status: 'ready' }, { affectedEdges: -1 }, { affectedEdges: 1.5 }]) {
    const response = await post(makeB1GrantRepo(identity, async () => ({
      requestId: body.requestId, status: 'disabling', affectedEdges: 1, ...change,
    }), env));
    assert.equal(response.status, 503);
  }
});

test('caller admins read the current reservation without credential material or client-selected gateway', async () => {
  for (const status of ['available', 'disabling', 'pending_deployment']) {
    const calls = [];
    const expected = { reservationId: body.reservationId, affectedEdges: 0, status };
    const repo = makeB1GrantRepo(identity, async (name, args) => {
      calls.push({ name, args });
      return { ...expected, secret: 'private' };
    }, env);
    const app = createApp({ createAuthRepository: () => ({}), createRepository: () => repo });
    const headers = { authorization: 'Bearer token' };
    assert.equal((await app.request(path)).status, 401);
    assert.equal((await app.request(path + '?gateway=1', { headers })).status, 422);
    const response = await app.request(path, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), expected);
    assert.deepEqual(calls, [{ name: 'app_api_apig_key_status', args: { p_user: user, p_app: appId,
      p_env: environment, p_gateway: gateway } }]);
  }
});
