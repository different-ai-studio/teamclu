import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { ApiError } from '../src/lib/http-utils.js';
import { readStageOneManagementConfig } from '../src/lib/app-api/stage-one.js';
const env = '00000000-0000-4000-8000-000000000001';
const appId = '00000000-0000-4000-8000-000000000002';
const routeId = '00000000-0000-4000-8000-000000000003';
const caller = '00000000-0000-4000-8000-000000000004';
const base = `/v1/apps/${appId}/internal-api/routes`;
const input = { environmentId: env, expectedVersion: 0, method: 'GET', path: '/internal/api/v1/items', enabled: true, callerAppIds: [caller] };
const view = { id: routeId, targetAppId: appId, method: 'GET', path: input.path, callerAppIds: [caller], enabled: true, version: 1, desiredGeneration: 1, appliedGeneration: null, state: 'pending', riskCodes: ['publication_pending'], errorCode: null };
function harness(repository?: any, config: any = { environmentId: env }) {
  const calls: any[] = [];
  const repo = repository ?? {
    listStageOneRoutes: async (...args: any[]) => { calls.push(['list', ...args]); return [view]; },
    putStageOneRoute: async (...args: any[]) => { calls.push(['put', ...args]); return view; },
  };
  const app = createApp({ stageOneManagement: config, createRepository: ({ accessToken }) => { calls.push(['factory', accessToken]); return repo; }, createAuthRepository: () => { throw Error('unused'); } } as any);
  async function request(body: any = input, headers: any = {}, method = 'PUT', path = `${base}/${routeId}`) {
    return app.request(path, { method, headers: { authorization: 'Bearer authenticated-token', 'Idempotency-Key': 'request-1', 'Content-Type': 'application/json', ...headers }, ...(method === 'GET' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
  }
  return { app, calls, request };
}
test('feature off is 404 before repository construction on unmigrated deployments', async () => {
  for (const flag of [undefined, 'false']) {
    const old = process.env.APP_API_STAGE_ONE_ENABLED;
    if (flag === undefined) delete process.env.APP_API_STAGE_ONE_ENABLED; else process.env.APP_API_STAGE_ONE_ENABLED = flag;
    try {
      let calls = 0;
      const app = createApp({ createRepository: () => { calls++; throw Error('schema missing'); }, createAuthRepository: () => ({}) });
      for (const method of ['GET', 'PUT']) assert.equal((await app.request(base + (method === 'PUT' ? `/${routeId}` : ''), { method, headers: { authorization: 'Bearer token' } })).status, 404);
      assert.equal(calls, 0);
    } finally { if (old === undefined) delete process.env.APP_API_STAGE_ONE_ENABLED; else process.env.APP_API_STAGE_ONE_ENABLED = old; }
  }
});
test('trusted flag rejects invalid values and enabled missing environment', () => {
  const saved = { flag: process.env.APP_API_STAGE_ONE_ENABLED, env: process.env.APP_API_GATEWAY_ENVIRONMENT_ID };
  try {
    process.env.APP_API_STAGE_ONE_ENABLED = 'yes';
    assert.throws(() => createApp({ createRepository: () => ({}), createAuthRepository: () => ({}) }), /APP_API_STAGE_ONE_ENABLED/);
    process.env.APP_API_STAGE_ONE_ENABLED = 'true'; delete process.env.APP_API_GATEWAY_ENVIRONMENT_ID;
    assert.throws(() => createApp({ createRepository: () => ({}), createAuthRepository: () => ({}) }), /APP_API_GATEWAY_ENVIRONMENT_ID/);
  } finally {
    if (saved.flag === undefined) delete process.env.APP_API_STAGE_ONE_ENABLED; else process.env.APP_API_STAGE_ONE_ENABLED = saved.flag;
    if (saved.env === undefined) delete process.env.APP_API_GATEWAY_ENVIRONMENT_ID; else process.env.APP_API_GATEWAY_ENVIRONMENT_ID = saved.env;
  }
});
test('human management enabled from deployment env needs no machine service token', async () => {
  const saved = [process.env.APP_API_STAGE_ONE_ENABLED, process.env.APP_API_GATEWAY_ENVIRONMENT_ID, process.env.APP_API_SERVICE_TOKEN];
  try {
    process.env.APP_API_STAGE_ONE_ENABLED = 'true'; process.env.APP_API_GATEWAY_ENVIRONMENT_ID = env; delete process.env.APP_API_SERVICE_TOKEN;
    const app = createApp({ createRepository: () => ({ listStageOneRoutes: async () => [] }), createAuthRepository: () => ({}) });
    assert.equal((await app.request(`${base}?environmentId=${env}`, { headers: { authorization: 'Bearer token' } })).status, 200);
  } finally {
    ['APP_API_STAGE_ONE_ENABLED', 'APP_API_GATEWAY_ENVIRONMENT_ID', 'APP_API_SERVICE_TOKEN'].forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
  }
});
test('missing bearer fails before repository', async () => {
  const h = harness();
  assert.equal((await h.request(input, { authorization: '' })).status, 401);
  assert.deepEqual(h.calls, []);
});
test('list collection and create use flat input, trusted environment and platform idempotency', async () => {
  const h = harness();
  const list = await h.request(null, {}, 'GET', `${base}?environmentId=${env}`);
  assert.equal(list.status, 200); assert.deepEqual(await list.json(), { items: [view], nextCursor: null });
  const put = await h.request(); assert.equal(put.status, 200); assert.deepEqual(await put.json(), view);
  assert.deepEqual(h.calls, [['factory', 'authenticated-token'], ['list', appId, env], ['factory', 'authenticated-token'], ['put', appId, routeId, { method: 'GET', path: input.path, callerAppIds: [caller], enabled: true }, 0, 'request-1', env, undefined]]);
  assert.equal(put.headers.get('cache-control'), 'no-store');
});
for (const [label, patch] of Object.entries({
  'wrong env': { environmentId: caller }, 'invalid env': { environmentId: 'dev' }, 'missing env': { environmentId: undefined },
  'caller user forgery': { callerUserId: caller }, 'team forgery': { teamId: caller }, 'upstream forgery': { upstream: 'https://evil.example' },
  'endpoint forgery': { endpoint: 'https://evil.example' }, 'key forgery': { keyId: 'key' }, 'private path forgery': { privateKeyPath: '/private/key' },
  'missing enabled': { enabled: undefined }, 'boolean type': { enabled: 'true' }, 'missing method': { method: undefined }, 'method case': { method: 'get' },
  'method alias': { method: '*' }, 'duplicate caller': { callerAppIds: [caller, caller] }, 'noncanonical caller': { callerAppIds: [caller.toUpperCase().replace('000004', '00000A')] },
  'invalid caller': { callerAppIds: ['caller'] }, 'no caller while enabled': { callerAppIds: [] }, 'caller limit': { callerAppIds: Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`) },
  'negative version': { expectedVersion: -1 }, 'unsafe version': { expectedVersion: Number.MAX_SAFE_INTEGER + 1 }, 'SQL integer overflow': { expectedVersion: 2147483648 }, 'fraction version': { expectedVersion: 1.1 }, 'missing version': { expectedVersion: undefined },
})) test(`reject ${label} without calling management repository`, async () => {
  const h = harness(); const res = await h.request({ ...input, ...patch });
  assert.equal(res.status, 422); assert.equal(h.calls.length, 1); assert.ok((await res.json() as any).error.requestId);
});
for (const path of ['/internal/api/v1/items/', '/internal/api/v1/a//b', '/internal/api/v1/a/../b', '/internal/api/v1/a/.', '/internal/api/v1/%61', '/internal/api/v1/{id}', '/internal/api/v1/*', '/internal/api/v1/a?q=1', '/internal/api/v1/a#b', '/Internal/api/v1/a', '/internal/api/v1/.hidden']) {
  test(`reject nonliteral path ${path}`, async () => { assert.equal((await harness().request({ ...input, path })).status, 422); });
}
test('explicit HEAD/OPTIONS and literal case remain distinct', async () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    const h = harness(); assert.equal((await h.request({ ...input, method, path: '/internal/api/v1/Items' })).status, 200);
    assert.equal(h.calls[1][3].method, method); assert.equal(h.calls[1][3].path, '/internal/api/v1/Items');
  }
});
test('reject malformed JSON, unknown query, invalid path IDs, missing idempotency', async () => {
  assert.equal((await harness().request('{')).status, 422);
  assert.equal((await harness().request([], {})).status, 422);
  assert.equal((await harness().request(input, { 'Idempotency-Key': '' })).status, 422);
  assert.equal((await harness().request(input, { 'Idempotency-Key': 'a'.repeat(201) })).status, 422);
  assert.equal((await harness().request(null, {}, 'GET', `${base}?environmentId=${env}&teamId=${caller}`)).status, 422);
  for (const query of ['', `?environmentId=${caller}`, '?environmentId=dev', `?environmentId=${env}&environmentId=${env}`]) assert.equal((await harness().request(null, {}, 'GET', base + query)).status, 422);
  assert.equal((await harness().request(input, {}, 'PUT', `${base}/invalid`)).status, 422);
  assert.equal((await harness().request(input, {}, 'PUT', `/v1/apps/invalid/internal-api/routes/${routeId}`)).status, 422);
});
test('bounded actual streamed body ignores absent or misleading Content-Length', async () => {
  for (const length of [undefined, '1', '70000']) {
    const h = harness(); let index = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(controller) { if (index++ < 10) controller.enqueue(new TextEncoder().encode(' '.repeat(8192))); else controller.close(); } });
    const headers: Record<string, string> = { authorization: 'Bearer token', 'Idempotency-Key': 'large' };
    if (length) headers['Content-Length'] = length;
    const res = await h.app.fetch(new Request(`https://fc.local${base}/${routeId}`, { method: 'PUT', headers, body: stream, duplex: 'half' } as any));
    assert.equal(res.status, 413); assert.equal(h.calls.length, 1);
  }
});
test('update and requested disable retain SQL receipt state', async () => {
  const disabled = { ...view, enabled: false, callerAppIds: [], version: 2, desiredGeneration: 2 };
  const h = harness({ putStageOneRoute: async () => disabled });
  const res = await h.request({ ...input, enabled: false, callerAppIds: [], expectedVersion: 1 });
  assert.equal(res.status, 200); assert.deepEqual(await res.json(), disabled);
});
test('HTTP maps stable management errors and excludes raw RPC/body details', async () => {
  for (const [status, code] of [[401, 'unauthorized'], [403, 'forbidden'], [409, 'conflict'], [422, 'validation_failed'], [503, 'unavailable']] as const) {
    const h = harness({ putStageOneRoute: async () => { throw new ApiError(status, code, 'safe'); } });
    const res = await h.request(); assert.equal(res.status, status); assert.equal((await res.json() as any).error.code, code);
  }
});

test('route responses allowlist DTO fields and never return passwords or private paths', async () => {
  const polluted = { ...view, password: 'secret-password', privateKeyPath: '/private/key', upstream: 'https://private.example', credentials: { password: 'nested-secret' } };
  const h = harness({ putStageOneRoute: async () => polluted, listStageOneRoutes: async () => [polluted] });
  const res = await h.request(); assert.deepEqual(await res.json(), view);
  const list = await h.request(null, {}, 'GET', `${base}?environmentId=${env}`);
  assert.deepEqual(await list.json(), { items: [view], nextCursor: null });
});
test('caller boundary accepts 100 distinct UUIDs and rejects nonarray', async () => {
  const callers = Array.from({ length: 100 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  const h = harness(); assert.equal((await h.request({ ...input, callerAppIds: callers })).status, 200);
  assert.deepEqual(h.calls[1][3].callerAppIds, callers);
  assert.equal((await harness().request({ ...input, callerAppIds: 'caller' })).status, 422);
});
test('list fails closed on malformed or over-capacity storage result', async () => {
  for (const result of [null, [null], Array(1001).fill(view), [{ ...view, state: 'applied', appliedGeneration: 1 }]]) {
    const h = harness({ listStageOneRoutes: async () => result });
    const res = await h.request(null, {}, 'GET', `${base}?environmentId=${env}`);
    assert.equal(res.status, 503);
  }
});
test('JSON size cap counts UTF8 bytes and allows a valid body at exactly 65536', async () => {
  const text = JSON.stringify(input);
  const h = harness(); assert.equal((await h.request(text + ' '.repeat(65536 - Buffer.byteLength(text)))).status, 200);
  assert.equal((await h.request(text + ' '.repeat(65537 - Buffer.byteLength(text)))).status, 413);
  assert.equal((await h.request('界'.repeat(22000))).status, 413);
});

test('trusted App allowlist accepts only distinct canonical UUIDs and fails closed when empty', async () => {
  const settings = { APP_API_STAGE_ONE_ENABLED: 'true', APP_API_GATEWAY_ENVIRONMENT_ID: env };
  assert.equal(readStageOneManagementConfig(settings)?.appAllowlist, undefined);
  const scoped = readStageOneManagementConfig({ ...settings, APP_API_STAGE_ONE_APP_ALLOWLIST: `${appId},${caller}` });
  assert.deepEqual(scoped?.appAllowlist, new Set([appId, caller]));
  for (const bad of [' ', `${appId},`, `${appId}, ${caller}`, `${appId},${appId}`, 'AAAA0000-0000-4000-8000-000000000002']) {
    assert.throws(() => readStageOneManagementConfig({ ...settings, APP_API_STAGE_ONE_APP_ALLOWLIST: bad }), /APP_API_STAGE_ONE_APP_ALLOWLIST/);
  }
  assert.equal(readStageOneManagementConfig({ APP_API_STAGE_ONE_ENABLED: 'false', APP_API_STAGE_ONE_APP_ALLOWLIST: 'bad' }), null);
  const empty = harness(undefined, readStageOneManagementConfig({ ...settings, APP_API_STAGE_ONE_APP_ALLOWLIST: '' }));
  assert.equal((await empty.request()).status, 404);
  assert.deepEqual(empty.calls.map(([kind]) => kind), ['factory']);
});

test('App allowlist limits management targets and each caller before any repository method', async () => {
  const h = harness(undefined, { environmentId: env, appAllowlist: new Set([appId, caller]) });
  const restricted = '/v1/apps/' + routeId + '/internal-api/routes';
  assert.equal((await h.request(null, {}, 'GET', `${restricted}?environmentId=${env}`)).status, 404);
  assert.equal((await h.request(input, {}, 'PUT', `${restricted}/${routeId}`)).status, 404);
  assert.equal((await h.request({ ...input, callerAppIds: [caller, routeId] })).status, 404);
  assert.deepEqual(h.calls.map(([kind]) => kind), ['factory', 'factory', 'factory']);
  assert.equal((await h.request()).status, 200);
  assert.equal((await h.request(null, {}, 'GET', `${base}?environmentId=${env}`)).status, 200);
});

test('scoped list omits existing routes outside the configured caller scope', async () => {
  const h = harness({
    listStageOneRoutes: async () => [view, { ...view, callerAppIds: [caller, routeId] }],
  }, { environmentId: env, appAllowlist: new Set([appId, caller]) });
  const list = await h.request(null, {}, 'GET', `${base}?environmentId=${env}`);
  assert.deepEqual(await list.json(), { items: [view], nextCursor: null });
});

test('GET exposes confirmed publication or safe failure while PUT only accepts the pending receipt', async () => {
  for (const row of [
    { ...view, state: 'applied', appliedGeneration: 3, riskCodes: [] },
    { ...view, enabled: false, callerAppIds: [], state: 'disabled', appliedGeneration: 1, riskCodes: [] },
    ...['PUBLISH_FAILED', 'ROUTE_NOT_PUBLISHED'].map(errorCode => ({
      ...view, state: 'failed', riskCodes: ['publication_failed'], errorCode,
    })),
  ]) {
    const h = harness({ listStageOneRoutes: async () => [{ ...row, privateKeyPath: '/private' }], putStageOneRoute: async () => row });
    const res = await h.request(null, {}, 'GET', `${base}?environmentId=${env}`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { items: [row], nextCursor: null });
    assert.equal((await h.request()).status, 503);
  }
});

test('GET rejects inconsistent publication states and unknown error codes without disclosing details', async () => {
  const applied = { ...view, state: 'applied', appliedGeneration: 2, riskCodes: [] };
  const failed = { ...view, state: 'failed', riskCodes: ['publication_failed'], errorCode: 'PUBLISH_FAILED' };
  for (const row of [
    { ...applied, enabled: false }, { ...applied, state: 'disabled' },
    { ...applied, desiredGeneration: 3 }, { ...applied, appliedGeneration: null },
    { ...applied, appliedGeneration: 1.5 }, { ...applied, appliedGeneration: Number.MAX_SAFE_INTEGER + 1 },
    { ...applied, errorCode: 'PUBLISH_FAILED' }, { ...applied, state: 'applying' },
    { ...failed, errorCode: 'raw-secret' }, { ...failed, appliedGeneration: 2 },
    { ...failed, riskCodes: [] }, { ...failed, errorCode: null },
    { ...view, appliedGeneration: 2 }, { ...view, riskCodes: ['publication_pending', 'raw-secret'] },
  ]) {
    const h = harness({ listStageOneRoutes: async () => [view, row] });
    const res = await h.request(null, {}, 'GET', `${base}?environmentId=${env}`);
    assert.equal(res.status, 503);
    assert.doesNotMatch(await res.text(), /raw-secret/);
  }
});
