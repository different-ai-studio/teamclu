import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import { makeDiagnosticRepo } from '../../src/lib/supabase-repo/app-api-diagnostics.js';

const target = randomUUID(), te = randomUUID(), user = randomUUID(), edgeId = randomUUID();
const query = { callerAppId: randomUUID(), callerAppEnvironmentId: randomUUID(), operationId: randomUUID() };
const base = `/v1/apps/${target}/environments/${te}/internal-api/grants`;
const url = base + '?' + new URLSearchParams(query);
const headers = { authorization: 'Bearer delegated-token', 'x-actor-id': randomUUID() };
function fixture(data: unknown, code?: string) {
  const calls = [];
  const app = createApp({ createAuthRepository: () => ({}),
    createRepository: ({ accessToken }) => makeDiagnosticRepo({
      getCurrentUser: async () => accessToken === 'delegated-token' ? { data: { user: { id: user } } } : { error: true },
      serviceRoleClient: async () => ({ async rpc(name, args) {
        calls.push([name,args]);
        return { data, error: code ? { code, message: 'secret' } : null };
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
