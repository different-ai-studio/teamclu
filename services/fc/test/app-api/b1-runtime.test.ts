import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { createApp } from '../../src/app.js';
import { makeB1GrantRepo } from '../../src/lib/app-api/b1-runtime.js';

const targetAppId = randomUUID(), targetAppEnvironmentId = randomUUID(), edgeId = randomUUID();
const userId = randomUUID(), actorId = randomUUID(), teamId = randomUUID();
const base = `/v1/apps/${targetAppId}/environments/${targetAppEnvironmentId}/internal-api/grants`;
const body = { requestId: edgeId, callerAppId: randomUUID(), callerAppEnvironmentId: randomUUID(),
  method: 'GET', path: '/internal/api/v1/items', operationId: randomUUID() };
const key = { targetAppId, targetAppEnvironmentId, edgeId };
const identity = async () => ({ data: { user: { id: userId } } });
const config = {
  APP_API_B1_ENABLED: 'true', APP_API_DIRECT_KONG_ENABLED: 'true', APP_API_SCOPED_KONG_ENABLED: 'true',
  APP_API_SCOPED_EVIDENCE_TOKEN: randomBytes(32).toString('base64url'), APP_API_B1_DATABASE_URL: 'postgres://unused/local',
};
function request(repo: object, method: string, path: string, data?: unknown, authenticated = true) {
  const app = createApp({ createAuthRepository: () => ({}), createRepository: () => repo });
  return app.request(path, { method, headers: { 'content-type': 'application/json',
    ...(authenticated ? { authorization: 'Bearer token' } : {}) }, body: JSON.stringify(data) });
}
test('OpenAPI requires a verified bearer and explicit environments, without an invoke endpoint', async () => {
  const spec = parse(await readFile(new URL('../../../../docs/openapi/teamclu-api.v1.yaml', import.meta.url), 'utf8'));
  const collection = '/v1/apps/{targetAppId}/environments/{targetAppEnvironmentId}/internal-api/grants';
  const post = spec.paths[collection].post, edge = spec.paths[collection + '/{edgeId}'];
  const schema = post.requestBody.content['application/json'].schema;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required.sort(), Object.keys(body).sort());
  assert.deepEqual(Object.keys(edge).sort(), ['delete', 'get']);
  for (const op of [post, edge.get, edge.delete]) {
    assert.deepEqual(op.security ?? spec.security, [{ bearerAuth: [] }]);
    assert.deepEqual(op.parameters.map(p => p.name), ['targetAppId', 'targetAppEnvironmentId', ...(op === post ? [] : ['edgeId'])]);
    for (const code of [401, 403, 404, 409, 422, 503]) assert.ok(op.responses[code]);
  }
});

test('strict target and caller IDs, exact paths and no authority fields, query or DELETE body', async () => {
  let calls = 0;
  const repo = {
    async prepareEnvironmentApiGrant(input, requestId) {
      calls++;
      const { requestId: _, ...expected } = body;
      assert.deepEqual(input, { ...expected, targetAppId, targetAppEnvironmentId });
      assert.equal(requestId, edgeId);
      return { edgeId, status: 'pending_deployment' };
    },
  };
  assert.equal((await request(repo, 'POST', base, body, false)).status, 401);
  for (const field of ['actorId','teamId','targetAppId','targetAppEnvironmentId','gatewayEnvironmentId','secret','revision']) {
    assert.equal((await request(repo, 'POST', base, { ...body, [field]: randomUUID() })).status, 422);
  }
  for (const changed of [{ callerAppEnvironmentId: undefined }, { method: 'get' }, { path: '/internal/api/v1/a/../b' }]) {
    assert.equal((await request(repo, 'POST', base, { ...body, ...changed })).status, 422);
  }
  assert.equal((await request(repo, 'POST', base + '?team=1', body)).status, 422);
  assert.equal((await request(repo, 'DELETE', base + '/' + edgeId, {})).status, 422);
  assert.equal((await request(repo, 'GET', base + '/default')).status, 422);
  assert.equal(calls, 0);
  const res = await request(repo, 'POST', base, body);
  assert.equal(res.status, 202);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { edgeId, status: 'pending_deployment' });
  assert.equal(calls, 1);
});
test('new grants fail closed on missing configuration and unverified identities', async () => {
  for (const setting of Object.keys(config)) {
    const repo = makeB1GrantRepo(identity, () => assert.fail('unexpected SQL'), { ...config, [setting]: undefined });
    assert.equal((await request(repo, 'POST', base, body)).status, 503);
  }
  const repo = makeB1GrantRepo(async () => ({ error: 'invalid' }), () => assert.fail('unexpected SQL'), config);
  assert.equal((await request(repo, 'GET', base + '/' + edgeId)).status, 401);
});
test('disabled admission keeps target-bound status and revoke in one authenticated transaction', async () => {
  let revoked = false, transactions = 0;
  const repo = makeB1GrantRepo(identity, async (_, run) => {
    transactions++;
    return run(async (sql, values) => {
      if (sql.includes('amux.actors')) {
        assert.deepEqual(values, [targetAppId, userId]);
        return { rows: [{ actor_id: actorId, team_id: teamId }] };
      }
      if (sql.includes('app_api_b1_grant_status')) {
        if (values[2] !== targetAppEnvironmentId) throw { code: 'PT404' };
        assert.deepEqual(values, [actorId, targetAppId, targetAppEnvironmentId, edgeId]);
        return { rows: [{ status: revoked ? 'revoking' : 'publication_confirmed' }] };
      }
      assert.match(sql, /app_api_revoke_environment_edge/);
      assert.deepEqual(values, [actorId, edgeId, teamId]);
      revoked = true;
      return { rows: [{ revoked }] };
    });
  }, { APP_API_B1_DATABASE_URL: config.APP_API_B1_DATABASE_URL });
  const url = base + '/' + edgeId;
  assert.equal((await request(repo, 'DELETE', url.replace(targetAppEnvironmentId, randomUUID()))).status, 404);
  assert.equal(revoked, false);
  assert.deepEqual(await (await request(repo, 'GET', url)).json(), { edgeId, status: 'publication_confirmed' });
  const res = await request(repo, 'DELETE', url);
  assert.equal(res.status, 202);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { edgeId, status: 'revoking' });
  assert.equal(transactions, 3);
});
test('provider authorization failures and malformed receipts cannot disclose driver data', async () => {
  for (const [code, status] of [['PT403',403],['PT409',409],['unknown',503],['',503]] as const) {
    const repo = makeB1GrantRepo(identity, async (_, run) => run(async sql => {
      if (sql.includes('amux.actors')) return { rows: [{ actor_id: actorId, team_id: teamId }] };
      if (code) throw { code, message: 'private' };
      return { rows: [{ status: 'private' }] };
    }), config);
    await assert.rejects(repo.getEnvironmentApiGrant(key), { statusCode: status, message: /^(?!.*private)/ });
  }
});

test('even an enabled POST refuses an owner swap or stale B2 entrypoints before accessing grants', async () => {
  for (const locked of [false, true]) {
    const queries: string[] = [];
    const repo = makeB1GrantRepo(identity, async (_, run) => run(async sql => {
      queries.push(sql);
      return { rows: [{ ready: queries.length === 1 && locked }] };
    }), config);
    assert.equal((await request(repo, 'POST', base, body)).status, 503);
    assert.match(queries[0], /pg_try_advisory_xact_lock_shared/);
    assert.equal(queries.length, locked ? 2 : 1);
    if (locked) {
      const install = await readFile(new URL('../../../supabase/manual/hangzhou-dev/app-api-b1-entrypoints.sql', import.meta.url), 'utf8');
      const hashes = [...install.matchAll(/md5\(pg_get_functiondef\(\w+\)\)<>'(\w+)'/g)].slice(-2);
      assert.equal(hashes.length, 2);
      for (const [, hash] of hashes) assert.ok(queries[1].includes(hash));
    }
  }
});
