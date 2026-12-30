import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../src/app.js';
import { makeCatalogRepo } from '../../src/lib/supabase-repo/app-api-catalog.js';

const id = (n: number) => 'daa12afe-1111-4111-8111-' + String(n).padStart(12, '0');
const docs = '/v1/apps/' + id(1) + '/internal-api/documents';
const catalog = '/v1/teams/' + id(2) + '/api-catalog';
const content = JSON.stringify({ openapi: '3.0.3', info: { title: 'Echo', version: '1' },
  paths: { '/internal/api/v1/echo': { get: { operationId: 'echo', responses: { '200': { description: 'OK' } } } } } });

function fixture(error?: string, disabled = false) {
  const calls: any[] = [];
  const app = createApp({
    stageOneManagement: { environmentId: id(3), defaultAccess: true, disabled },
    createAuthRepository: () => ({}),
    createRepository: ({ accessToken }) => makeCatalogRepo({
      getCurrentUser: async () => ({ data: { user: accessToken === 'owner' ? { id: id(4) } : null } }),
      serviceRoleClient: async () => ({
        async rpc(name, args) {
          assert.equal(name, args.p_action !== 'validate' ? 'app_api_origin_catalog' : 'app_api_catalog');
          calls.push(args);
          if (!error && ['list', 'detail'].includes(args.p_action)) {
            const { appEnvironmentId, operationId } = args.p_input;
            const entry = { id: id(6), path: '/internal/api/v2/echo', appEnvironmentId: appEnvironmentId ?? null };
            if (args.p_action === 'list') return { data: { items: [entry], nextCursor: null } };
            if (operationId === id(7) && !appEnvironmentId) {
              return { error: { code: 'PT409', message: 'app_api_ambiguous_environment' } };
            }
            return { data: { ...entry, id: operationId } };
          }
          return error ? { error: { code: error, message: 'private SQL' } } : { data: { version: 1 } };
        },
      }),
    }),
  });
  const request = (path: string, body?: unknown, token = 'owner', key = 'key') => app.request(path, {
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'idempotency-key': key },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  return { calls, request };
}

test('published catalog uses authenticated identity and bounded team filters, never client-supplied scope', async () => {
  const { calls, request } = fixture();
  for (const q of ['limit=101','limit=0','limit=1&limit=2','method=TRACE','teamId=x','callerAppEnvironmentId=x']) {
    assert.equal((await request(catalog + '?' + q)).status, 422, q);
  }
  assert.equal((await request(catalog, undefined, 'expired')).status, 401);
  assert.equal(calls.length, 0);
  assert.equal((await request(catalog + '?q=echo&method=GET')).status, 200);
  assert.deepEqual(calls[0], { p_action: 'list', p_caller_user_id: id(4), p_team_id: id(2), p_app_id: null,
    p_app_environment_id: null, p_candidate: null, p_input: { q: 'echo', method: 'GET', limit: 20 } });
  const detail = await request(catalog + '/' + id(6));
  assert.equal(detail.status, 200);
  assert.equal((await detail.json() as any).appEnvironmentId, null);
  assert.deepEqual(calls[1].p_input, { operationId: id(6) });
});

test('validate is read-only, draft persists parsed operations only and publish binds confirmation', async () => {
  const { calls, request } = fixture();
  const result = await request(docs + '/validate', { content });
  assert.equal(result.status, 200);
  const { digest, operationCount, version } = await result.json() as any;
  assert.equal(operationCount, 1);
  assert.equal(version, 1);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal((await request(docs, { content, expectedVersion: 0 })).status, 200);
  assert.equal((await request(docs + '/' + id(5) + '/diff')).status, 200);
  const publish = { digest, expectedVersion: 1, compatibilityPolicy: 'compatible', migrationNotes: 'first release' };
  const path = docs + '/' + id(5) + '/publish';
  assert.equal((await request(path, { ...publish, confirmTeamVisibility: true, expectedVersion: 0 })).status, 422);
  assert.equal((await request(path, publish)).status, 422);
  assert.equal((await request(path, { ...publish, confirmTeamVisibility: true })).status, 200);
  assert.deepEqual(calls.map(c => c.p_action), ['validate','validate','draft','diff','publish']);
  for (const c of calls) {
    assert.equal(c.p_input.gatewayEnvironmentId, id(3));
    assert.equal(c.p_app_id, id(1));
    assert.equal(c.p_input.content, undefined);
  }
  assert.equal(calls[2].p_input.operations[0].method, 'GET');
  assert.equal(calls[4].p_input.documentId, id(5));
  assert.equal(calls[4].p_input.idempotencyKey, 'key');
});

test('fail closed on invalid writes, stale versions, permission failures and unavailable database', async () => {
  const { request, calls } = fixture();
  for (const body of [{ content, expectedVersion: 0, actorId: id(4) }, { content, expectedVersion: -1 }, { content }]) {
    assert.equal((await request(docs, body)).status, 422);
  }
  assert.equal((await request(docs, { content, expectedVersion: 0 }, 'owner', '')).status, 422);
  assert.equal(calls.length, 0);
  for (const status of [403,404,409,422,503]) {
    const f = fixture('PT' + status);
    const res = await f.request(docs + '/validate', { content: 'malformed' });
    assert.equal(res.status, status);
    assert.doesNotMatch(await res.text(), /private SQL/);
  }
  assert.equal((await fixture(undefined,true).request(catalog)).status, 404);
});

test('catalog can be disabled independently from authorization', async () => {
  const app = createApp({
    stageOneManagement: { environmentId: id(3), defaultAccess: true, catalogDisabled: true },
    createAuthRepository: () => ({}), createRepository: () => ({}),
  });
  assert.equal((await app.request(catalog, { headers: { authorization: 'Bearer owner' } })).status, 404);
});

test('list and detail scope discovery by environment, rejecting ambiguous operations and forged parameters', async () => {
  const { calls, request } = fixture();
  const detail = catalog + '/' + id(7);
  for (const path of [catalog, detail]) {
    for (const q of ['appEnvironmentId=default', 'appEnvironmentId=', 'gatewayEnvironmentId=' + id(9),
      'appEnvironmentId=' + id(8) + '&appEnvironmentId=' + id(9)]) {
      assert.equal((await request(path + '?' + q)).status, 422);
    }
  }
  assert.equal((await request(detail + '?limit=1')).status, 422);
  assert.equal(calls.length, 0);
  const conflict = await request(detail);
  assert.equal(conflict.status, 409);
  assert.match(await conflict.text(), /app_api_ambiguous_environment/);
  for (const appEnvironmentId of [id(8),id(9)]) {
    const query = '?appEnvironmentId=' + appEnvironmentId;
    const list = await request(catalog + query + '&appId=' + id(1));
    assert.equal(list.status, 200);
    assert.equal((await list.json() as any).items[0].appEnvironmentId, appEnvironmentId);
    const item = await request(detail + query);
    assert.equal(item.status, 200);
    assert.equal((await item.json() as any).appEnvironmentId, appEnvironmentId);
    assert.deepEqual(calls.at(-2).p_input, { limit: 20, appId: id(1), appEnvironmentId });
    assert.deepEqual(calls.at(-1).p_input, { operationId: id(7), appEnvironmentId });
  }
  for (const call of calls) {
    assert.equal(call.p_app_environment_id, null);
    assert.equal(call.p_candidate, null);
    assert.equal(call.p_team_id, id(2));
    assert.equal(call.p_app_id, null);
  }
});
