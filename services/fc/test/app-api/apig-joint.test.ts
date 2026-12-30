import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../../src/app.js';
import { makeB1GrantRepo } from '../../src/lib/app-api/b1-runtime.js';
import { startAppApiControllers } from '../../src/lib/app-api/controller-startup.js';
import { runApigOnce } from '../../src/lib/app-api/apig-controller.js';
import { makeDiagnosticRepo } from '../../src/lib/supabase-repo/app-api-diagnostics.js';
import { fixture } from './apig-fixture.js';
import { platform } from './apig-joint-pg.js';
import { interruptGrant } from './apig-interrupt.js';

// Run from services/fc with APP_API_APIG_JOINT=1 node --import tsx --test test/app-api/apig-joint.test.ts.
// Uses the offline PG17 runner shared with the DNS origin tests. No database URL or cloud credentials.
test('Hono + PG17: restart after APIG accepted a rule recovers its lease without replay, then revokes', {
  skip: process.env.APP_API_APIG_JOINT === undefined, timeout: 240_000,
}, async t => {
  assert.equal(process.env.APP_API_APIG_JOINT, '1');
  const { ids, query, execute, rpc: serviceRpc } = await platform(t);
  // One psql session serves both startup loops and Hono. Serialize whole transactions.
  let idle = Promise.resolve();
  const rpc: typeof serviceRpc = (name, args) => {
    const pending = idle.then(() => serviceRpc(name, args));
    idle = pending.then(() => {}, () => {});
    return pending;
  };
  const { gateway, callerAppId, targetAppId, at, bp, operationId, path } = ids;
  const user = (await query('select user_id from amux.actors where id=$1', [ids.actorId])).rows[0].user_id;
  await execute("insert into amux.app_api_apig_gateways values(:'env','gw','123','cn-hangzhou','env','api');");
  const host = bp + '.internal.example';
  const config = { gatewayEnvironmentId: gateway, instanceId: 'gw', httpApiId: 'api', environmentId: 'env',
    region: 'cn-hangzhou', accountId: '123', domainIds: { [host]: 'dom' },
    privateSuffix: 'internal.example', quotaVerified: true, privateDnsVerified: true };
  const env = { APP_API_APIG_CONFIG: JSON.stringify(config), APP_API_APIG_ADMISSION_ENABLED: 'true',
    APP_SECRETS_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  const { call, writes, rows } = fixture(host);
  const grants = `/v1/apps/${targetAppId}/environments/${bp}/internal-api/grants`;
  const key = `/v1/apps/${callerAppId}/environments/${at}/internal-api/reauthorize`;
  const input = { callerAppId, callerAppEnvironmentId: at, operationId, method: 'GET', path };
  const check = grants + '?' + new URLSearchParams({ callerAppId, callerAppEnvironmentId: at, operationId });
  function boot() {
    const getCurrentUser = async () => ({ data: { user: { id: user } } });
    const app = createApp({ createAuthRepository: () => ({}), createRepository: () => ({
      ...makeB1GrantRepo(getCurrentUser, rpc, env),
      ...makeDiagnosticRepo({ getCurrentUser, serviceRoleClient: async () => ({
        rpc: async (name, args) => ({ data: await rpc(name, args) }),
      }) }),
    }) });
    return async (url: string, method = 'GET', fields?: object) => {
      const requestId = randomUUID();
      const response = await app.request(url, { method, headers: {
        authorization: 'Bearer local-fixture', ...(method !== 'GET' && { 'idempotency-key': requestId }),
        ...(fields && { 'content-type': 'application/json' }),
      }, body: fields && JSON.stringify({ ...fields, requestId }) });
      assert.equal(response.status, method === 'GET' ? 200 : 202);
      const data = await response.text();
      assert.ok(!/apiKey|ciphertext|secretId|Authorization/i.test(data));
      return JSON.parse(data);
    };
  }
  const initial = boot();
  assert.equal((await initial(check)).grant, null);
  const receipt = await initial(grants, 'POST', input);
  const edge = grants + '/' + receipt.edgeId;
  assert.equal(receipt.status, 'pending_deployment');
  assert.deepEqual((await initial(check)).grant, receipt);
  const pending = await initial(key);
  assert.equal(pending.status, 'pending_deployment');
  const run = () => runApigOnce({ config, rpc, owner: randomUUID(), call, env });
  assert.equal(await run(), false);
  assert.deepEqual(writes, []);

  await query("select pg_temp.b1_joint_deploy($1,'prod')", [receipt.edgeId]);
  const delivered = await initial(key);
  assert.equal(delivered.status, 'available');
  assert.equal(delivered.reservationId, pending.reservationId);
  assert.equal(await run(), false, 'credential delivery alone cannot publish an unverified backend');
  assert.deepEqual(writes, []);
  const target = (await query(
    'select current_deployment_id, api_serving_epoch, binding_revision from amux.app_environments where id=$1', [bp],
  )).rows[0];
  assert.equal(await rpc('app_api_apig_verified', { p_gateway: gateway, p_environment: bp,
    p_attempt: target.current_deployment_id, p_qualifier: '4', p_epoch: target.api_serving_epoch,
    p_binding_revision: target.binding_revision }), true);
  const runDns = () => runApigOnce({ config, rpc, owner: randomUUID(), call, env, dns: true });
  assert.equal(await runDns(), false, 'DNS must not adopt a verified FC3 job');
  await interruptGrant(rpc, call, env);
  assert.equal(rows.QueryConsumerAuthorizationRules.length, 1);
  const before = writes.slice();
  const restarted = boot();
  assert.equal((await restarted(edge)).status, 'accepted');
  assert.equal(await run(), false, 'the first lease is still held');
  await execute(`update amux.app_api_apig_jobs set lease_until=clock_timestamp()-interval '1 second'
    where state='running' and environment_id=:'env';`);

  env.APP_API_APIG_ADMISSION_ENABLED = 'false';
  const stop = startAppApiControllers(env, rpc, call);
  assert.ok(stop);
  try {
    for (let i = 0; i < 30 && (await restarted(edge)).status !== 'publication_confirmed'; i++) await delay(100);
    assert.equal((await restarted(edge)).status, 'publication_confirmed');
    assert.deepEqual(writes, before);
    assert.equal((await restarted(edge, 'DELETE')).status, 'revoking');
    for (let i = 0; i < 50 && rows.QueryConsumerAuthorizationRules.length; i++) await delay(100);
    assert.equal(rows.QueryConsumerAuthorizationRules.length, 0);
    assert.equal((await restarted(edge)).status, 'revoking', 'absence alone cannot settle an interrupted grant');
    // The interrupted write requires one delayed withdrawal recheck (10s plus controller ticks).
    for (let i = 0; i < 80 && (await restarted(edge)).status !== 'revocation_confirmed'; i++) await delay(250);
    assert.equal((await restarted(check)).grant.status, 'revocation_confirmed');
    assert.equal(rows.QueryConsumerAuthorizationRules.length, 0);
  } finally {
    await stop();
  }
  env.APP_API_APIG_ADMISSION_ENABLED = 'true';
  assert.equal(await runDns(), false);
  assert.equal(await run(), false);
  assert.deepEqual(writes.slice(before.length), ['RemoveConsumerAuthorizationRule']);
  assert.equal((await boot()(edge)).status, 'revocation_confirmed');
});
