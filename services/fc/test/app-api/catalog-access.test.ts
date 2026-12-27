import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callerCredentialKind } from '../../src/lib/app-api/caller-credentials.js';
import { open } from '../../src/lib/provisioning/app-secrets.js';
import { encryptionKey, fixture, id, token } from './catalog-access-fixture.js';

const create = { targetAppId: id(2), operationIds: [id(5)], purpose: 'sync' };
const decision = 'inbox/' + id(6) + '/decision';
const approve = { expectedVersion: 1, previewToken: token, callerAppId: id(2), approvedOperationIds: [id(5)] };

test('create, list, cancel and inbox isolate caller view from provider-only preview and unrelated callers', async () => {
  const { request, calls } = fixture();
  for (const [path, body] of [['requests',create], ['requests',undefined], ['requests/' + id(6) + '/cancel',{ expectedVersion: 1 }], ['inbox',undefined]] as const) {
    const res = await request(path, body ? 'POST' : 'GET', body);
    assert.equal(res.status, 200);
    const json = await res.json() as any;
    assert.doesNotMatch(JSON.stringify(json), /private SQL|callerAppIds/);
    assert.equal((body ? json : json.items[0]).previewToken, path === 'inbox' ? token : undefined);
  }
  assert.deepEqual(calls.map(c => c.p_action), ['create','list','cancel','inbox']);
  assert.deepEqual(calls[0], { name: 'app_api_requests', p_app_id: id(1), p_caller_user_id: id(4), p_action: 'create',
    p_input: { ...create, gatewayEnvironmentId: id(3), idempotencyKey: 'key' }, p_ciphertexts: {} });
  assert.deepEqual(calls[2].p_input, { expectedVersion: 1, requestId: id(6), gatewayEnvironmentId: id(3), idempotencyKey: 'key' });
});

test('decisions forward the exact subset with version and preview, reject-all needs no credentials', async t => {
  const { calls, request } = fixture();
  assert.equal((await request(decision, 'POST', { ...approve, approvedOperationIds: [] })).status, 200);
  assert.deepEqual(calls[0].p_ciphertexts, {});
  encryptionKey(t);
  assert.equal((await request(decision, 'POST', approve)).status, 200);
  assert.equal(calls[1].p_action, 'decision');
  assert.deepEqual(calls[1].p_input, { ...approve, requestId: id(6), gatewayEnvironmentId: id(3), idempotencyKey: 'key' });
  assert.equal(open(callerCredentialKind(id(3), id(2)), calls[1].p_ciphertexts[id(2)]).length, 43);
});

test('requests reject untrusted scope, malformed sets, missing idempotency and stale or malformed previews', async () => {
  const { request, privileged } = fixture();
  for (const bad of [{ operationIds: [] }, { operationIds: [id(5),id(5)] }, { operationIds: Array.from({length:51},(_,i)=>id(i)) },
    { purpose: ' ' }, { purpose: 'a'.repeat(1001) }, { callerAppEnvironmentId: id(2) }, { gatewayEnvironmentId: id(3) }]) {
    assert.equal((await request('requests', 'POST', { ...create, ...bad })).status, 422);
  }
  for (const bad of [{ approvedOperationIds: [id(5),id(5)] }, { previewToken: 'x' }, { expectedVersion: 0 }, { actorId: id(2) }]) {
    assert.equal((await request(decision, 'POST', { ...approve, ...bad })).status, 422);
  }
  assert.equal((await request('requests', 'POST', create, 'owner', '')).status, 422);
  assert.equal((await request('inbox?teamId=x')).status, 422);
  assert.equal(privileged(), 0);
  assert.equal((await fixture({ controllerUnavailable: true }).request(decision, 'POST', approve)).status, 503);
});

test('only safe conflict reasons cross the RPC boundary', async () => {
  for (const status of [403,404,409,422,503]) {
    const res = await fixture({}, 'PT' + status).request('inbox');
    assert.equal(res.status, status);
    assert.doesNotMatch(await res.text(), /private SQL/);
  }
  const conflict = await fixture({}, 'PT409', 'app_api_provider_limit').request('inbox');
  assert.match(await conflict.text(), /app_api_provider_limit/);
});

test('discard an RPC receipt from another request, caller or target even when the local App matches', async t => {
  encryptionKey(t);
  const { request } = fixture();
  for (const [path, body] of [
    ['requests/' + id(7) + '/cancel', { expectedVersion: 1 }],
    ['requests', { ...create, targetAppId: id(7) }],
    [decision, { ...approve, callerAppId: id(7) }],
  ] as const) {
    const res = await request(path, 'POST', body);
    assert.equal(res.status, 503);
    assert.doesNotMatch(await res.text(), /sync|private SQL/);
  }
});

test('request pages have bounded filters and propagate the next cursor without accepting scope', async () => {
  const { calls, request } = fixture();
  for (const q of ['limit=0','limit=51','limit=2&limit=2','cursor=no','requestId=no','appId='+id(9)]) {
    assert.equal((await request('requests?' + q)).status, 422);
  }
  assert.equal(calls.length, 0);
  const page = await request('inbox?limit=1&cursor=' + id(7) + '&requestId=' + id(6));
  assert.equal(page.status, 200);
  assert.deepEqual(calls[0].p_input, { gatewayEnvironmentId: id(3), limit: 1, cursor: id(7), requestId: id(6) });
  assert.equal((await page.json() as any).nextCursor, id(6));
});
