import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import { makeCatalogRepo } from '../../src/lib/supabase-repo/app-api-catalog.js';
import { makeDiagnosticRepo } from '../../src/lib/supabase-repo/app-api-diagnostics.js';

const target = randomUUID(), te = randomUUID(), user = randomUUID(), edgeId = randomUUID();
const query = { callerAppId: randomUUID(), callerAppEnvironmentId: randomUUID(), operationId: randomUUID() };
const base = `/v1/apps/${target}/environments/${te}/internal-api/grants`;
const url = base + '?' + new URLSearchParams(query);
const headers = { authorization: 'Bearer delegated-token', 'x-actor-id': randomUUID() };
const gatewayEnvironmentId = randomUUID();
const configured = {
  APP_API_APIG_ADMISSION_ENABLED: 'true',
  APP_API_APIG_CONFIG: JSON.stringify({ gatewayEnvironmentId, instanceId: 'gw', httpApiId: 'api',
    environmentId: 'env', accountId: '123', region: 'cn-hangzhou',
    domainIds: { [te + '.internal.example']: 'dom' }, privateSuffix: 'internal.example',
    privateDnsVerified: true, quotaVerified: true }),
  APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
};
function fixture(data: unknown, code?: string, env: NodeJS.ProcessEnv = configured) {
  const calls = [];
  const app = createApp({ createAuthRepository: () => ({}),
    createRepository: ({ accessToken }) => makeDiagnosticRepo({
      env,
      getCurrentUser: async () => accessToken === 'delegated-token' ? { data: { user: { id: user } } } : { error: true },
      serviceRoleClient: async () => ({ async rpc(name, args) {
        calls.push([name,args]);
        return { data: typeof data === 'function' ? data(name, args) : data, error: code ? { code, message: 'secret' } : null };
      } }),
    }),
  });
  return { app, calls };
}

test('delegated target admin checks exactly one pair using the verified bearer without invoking the provider', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected network'); });
  for (const grant of [null, { edgeId, status: 'publication_confirmed' }, { edgeId, status: 'revoking' }]) {
    const { app, calls } = fixture({ grant: grant && { ...grant, key: 'secret' }, token: 'secret' });
    const response = await app.request(url, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { grant });
    assert.deepEqual(calls, [['app_api_apig_diagnose', {
      p_user: user, p_target: target, p_te: te, p_caller: query.callerAppId,
      p_ce: query.callerAppEnvironmentId, p_op: query.operationId,
    }]]);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('missing environments, forged agent authority, duplicate parameters and business requests never reach SQL', async () => {
  const { app, calls } = fixture({});
  for (const path of [base, url + '&actorId=' + user, url + '&agentId=' + user, url + '&operationId=' + edgeId,
    url.replace(query.callerAppEnvironmentId, 'default'), url.replace(te, 'default'), url + '&confirmed=true']) {
    assert.equal((await app.request(path, { headers })).status, 422);
  }
  assert.equal((await app.request(url)).status, 401);
  assert.equal((await app.request(url, { headers: { authorization: 'Bearer invalid' } })).status, 401);
  assert.equal((await app.request(url.replace('/environments/' + te, ''), { headers })).status, 404);
  assert.equal((await app.request(base + '/invoke', { method: 'POST', headers })).status, 404);
  assert.deepEqual(calls, []);
});

test('caller admin, ordinary member, cross-team and stale context denials never expose private driver data', async () => {
  for (const [code, expected] of [['PT403',403], ['PT404',404], ['PT409',409], ['other',503]] as const) {
    const result = await fixture(null, code).app.request(url, { headers });
    assert.equal(result.status, expected);
    assert.doesNotMatch(await result.text(), /secret/);
  }
  for (const data of [{}, { grant: { edgeId, status: 'unknown' } }, { grant: { edgeId: 'secret', status: 'accepted' } }]) {
    assert.equal((await fixture(data).app.request(url, { headers })).status, 503);
  }
});

const origin = base.replace('/grants', '/origin');
const post = (body: unknown) => ({
  method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const accepted = { revision: 1, deploymentId: randomUUID(), status: 'passed',
  checkedAt: '2026-12-30T12:01:02.123456+08:00', failure: null };
const scope = { p_app: target, p_environment: te, p_user: user };

test('origin status and fixed recheck expose only the verified environment receipt', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected network'); });
  for (const receipt of [
    { revision: null, deploymentId: null, status: 'unconfigured', checkedAt: null, failure: null },
    { ...accepted, status: 'pending_deployment', deploymentId: null, checkedAt: null },
    { ...accepted, status: 'pending', checkedAt: null }, accepted,
    { ...accepted, status: 'failed', failure: 'wrong' },
    { ...accepted, status: 'unknown', failure: 'unavailable' },
  ]) {
    const { app, calls } = fixture({ ...receipt, ciphertext: 'secret', message: 'secret' });
    for (const response of [await app.request(origin, { headers }), await app.request(origin + '/recheck', post({}))]) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), receipt);
    }
    assert.deepEqual(calls, ['status','recheck'].map(p_action => ['app_api_origin_status', { ...scope, p_action }]));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('origin cannot accept proxy input, forged authority, missing CAS or malformed evidence', async () => {
  const { app, calls } = fixture(accepted);
  assert.equal((await app.request(origin)).status, 401);
  assert.equal((await app.request(origin + '/reset', { ...post({ expectedRevision: 1 }),
    headers: { authorization: 'Bearer invalid' } })).status, 401);
  for (const response of [
    await app.request(origin + '?userId=' + user, { headers }),
    await app.request(origin.replace(te, 'default'), { headers }),
    await app.request(origin + '/recheck', post({ path: '/private' })),
    await app.request(origin + '/reset', post({ expectedRevision: 1, agentId: user })),
    ...await Promise.all([0,-1,1.1,'1',null,undefined].map(expectedRevision =>
      app.request(origin + '/reset', post({ expectedRevision })))),
  ]) assert.equal(response.status, 422);
  assert.deepEqual(calls, []);
  for (const key of Object.keys(accepted)) {
    const response = await fixture({ ...accepted, [key]: 'secret' }).app.request(origin, { headers });
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /secret/);
  }
});

test('denied origin actions never read the secret or disclose SQL errors', async () => {
  for (const [code, status] of [['PT403',403],['PT404',404],['PT409',409],['other',503]] as const) {
    const { app, calls } = fixture(null, code);
    for (const response of [await app.request(origin, { headers }), await app.request(origin + '/recheck', post({})),
      await app.request(origin + '/reset', post({ expectedRevision: 1 }))]) {
      assert.equal(response.status, status);
      assert.doesNotMatch(await response.text(), /secret/);
    }
    assert.deepEqual(calls.map(([name]) => name), Array(3).fill('app_api_origin_status'));
  }
  const empty = fixture({ revision: null, deploymentId: null, status: 'unconfigured', checkedAt: null, failure: null });
  assert.equal((await empty.app.request(origin + '/reset', post({ expectedRevision: 1 }))).status, 409);
  assert.equal(empty.calls.length, 1);
});

test('reset checks the admin before secret lookup and passes the original CAS on retries', async () => {
  const id = randomUUID();
  for (const revision of [1,2]) {
    const { app, calls } = fixture((name, args) => name === 'app_api_origin_status' ? { ...accepted, revision } : {
      id, app_id: target, app_environment_id: te, kind: 'app_api_origin_key', encryption_version: 2,
      credential_revision: args.p_action === 'reset' ? 2 : revision, revoked_at: null, ciphertext: 'secret',
    });
    const response = await app.request(origin + '/reset', post({ expectedRevision: 1 }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { revision: 2 });
    assert.deepEqual(calls[0], ['app_api_origin_status', { ...scope, p_action: 'status' }]);
    assert.deepEqual(calls.slice(1).map(([name,args]) => [name,args.p_action,args.p_user_id,args.p_expected_revision]),
      [['app_api_origin_secret','read',null,null],['app_api_origin_secret','reset',user,1]]);
  }
});

test('closed or unconfigured APIG preserves diagnostic reads and blocks origin mutations', async () => {
  for (const env of [{}, { ...configured, APP_API_APIG_ADMISSION_ENABLED: 'false' }]) {
    const { app, calls } = fixture(accepted, undefined, env);
    assert.equal((await app.request(origin, { headers })).status, 200);
    assert.equal((await app.request(origin + '/recheck', post({}))).status, 409);
    assert.equal((await app.request(origin + '/reset', post({ expectedRevision: 1 }))).status, 409);
    assert.ok(calls.every(([name,args]) => name === 'app_api_origin_status' && args.p_action === 'status'));
  }
});

test('scoped validation and diff use the configured APIG and SQL checks environment ownership', async () => {
  const calls = [];
  const app = createApp({
    stageOneManagement: { environmentId: randomUUID(), defaultAccess: true },
    createAuthRepository: () => ({}),
    createRepository: () => makeCatalogRepo({
      env: configured,
      getCurrentUser: async () => ({ data: { user: { id: user } } }),
      serviceRoleClient: async () => ({ async rpc(name, args) {
        calls.push([name,args]);
        if (args.p_app_environment_id !== te) return { error: { code: 'PT409' } };
        return { data: { version: 1, changes: [] } };
      } }),
    }),
  });
  const docs = '/v1/apps/' + target + '/internal-api/documents';
  const diff = docs + '/' + edgeId + '/diff';
  const content = JSON.stringify({ openapi: '3.0.3', info: { title: 'Echo', version: '2' },
    paths: { '/internal/api/v2/echo': { get: { responses: { '200': { description: 'OK' } } } } } });
  for (const q of ['?appEnvironmentId=default','?actorId=' + user,'?appEnvironmentId=' + te + '&appEnvironmentId=' + te]) {
    assert.equal((await app.request(diff + q, { headers })).status, 422);
  }
  assert.equal((await app.request(docs + '/validate', post({ content, appEnvironmentId: te }))).status, 200);
  assert.equal((await app.request(diff + '?appEnvironmentId=' + te, { headers })).status, 200);
  assert.equal((await app.request(diff, { headers })).status, 409);
  assert.deepEqual(calls.map(([name,args]) => [name,args.p_action,args.p_app_environment_id,args.p_candidate]),
    [['app_api_origin_catalog','validate',te,null],['app_api_origin_catalog','diff',te,null],
      ['app_api_origin_catalog','diff',null,null]]);
  assert.equal(calls[1][1].p_input.gatewayEnvironmentId, gatewayEnvironmentId);
  assert.equal(calls[1][1].p_input.documentId, edgeId);
});
