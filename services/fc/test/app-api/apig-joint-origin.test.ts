import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { runApigOnce } from '../../src/lib/app-api/apig-controller.js';
import { makeB1GrantRepo } from '../../src/lib/app-api/b1-runtime.js';
import { openOriginKey, originCandidate, type SecretRow } from '../../src/lib/provisioning/environment-secrets.js';
import { fixture } from './apig-fixture.js';
import { platform } from './apig-joint-pg.js';

// Offline PG17 and a simulated APIG. No FC calls or external database URLs.
test('PG17 DNS grants share a pinned origin, replay a lost ACK and revoke independently during reset', {
  skip: process.env.APP_API_APIG_JOINT === undefined, timeout: 240_000,
}, async t => {
  assert.equal(process.env.APP_API_APIG_JOINT, '1');
  const { ids, query, execute, rpc } = await platform(t);
  const { gateway, callerAppId, targetAppId, at, ap, bp, operationId, path } = ids;
  const user = (await query('select user_id from amux.actors where id=$1', [ids.actorId])).rows[0].user_id;
  const host = bp + '.internal.example';
  const origin = 'prod.cn-hangzhou-vpc.fcapp.run';
  const config = { gatewayEnvironmentId: gateway, instanceId: 'gw', httpApiId: 'api', environmentId: 'env',
    region: 'cn-hangzhou', accountId: '123', domainIds: { [host]: 'dom' }, originDomainIds: { [origin]: 'dom' },
    privateSuffix: 'internal.example', quotaVerified: true, privateDnsVerified: true };
  const env = { APP_API_APIG_CONFIG: JSON.stringify(config), APP_API_APIG_ADMISSION_ENABLED: 'true',
    APP_SECRETS_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  const { call, writes, rows } = fixture(host, undefined, { dom: origin });
  const repo = makeB1GrantRepo(async () => ({ data: { user: { id: user } } }), rpc, env);
  const run = (service = rpc, dns = true) => runApigOnce({ config, rpc: service, owner: randomUUID(), call, env, dns });
  const target = { targetAppId, targetAppEnvironmentId: bp };
  const scope = { appId: targetAppId, appEnvironmentId: bp };
  const secret = (action: 'ensure' | 'read' | 'reset', id?: string) => rpc('app_api_origin_secret', {
    p_app_id: targetAppId, p_app_environment_id: bp, p_user_id: user, p_action: action,
    p_candidate: action === 'read' ? null : originCandidate(scope, env, id),
    p_expected_revision: action === 'reset' ? 1 : null,
  }) as Promise<SecretRow>;
  await execute(String.raw`\i fixtures/app_api_origin_deploy.psql
insert into amux.app_api_apig_gateways values(:'env','gw','123','cn-hangzhou','env','api');`);
  const serving = await secret('ensure');
  await execute("select pg_temp.accept_origin(:'b',:'eb',:'env');");

  async function deploy(callerAppEnvironmentId: string) {
    const input = { ...target, callerAppId, callerAppEnvironmentId, operationId, method: 'GET', path };
    const { edgeId, status } = await repo.prepareEnvironmentApiGrant(input, randomUUID());
    assert.equal(status, 'pending_deployment');
    assert.equal(await run(), false);
    await query("select pg_temp.b1_joint_deploy($1,'prod')", [edgeId]);
    return { ...target, edgeId };
  }
  const first = await deploy(at);
  assert.equal(await run(rpc, false), false, 'legacy worker must not lease DNS work');
  assert.equal(await run(), true);
  assert.equal((await repo.getEnvironmentApiGrant(first)).status, 'publication_confirmed');
  assert.deepEqual(rows.ListServices.map(s => [s.sourceType, s.addresses]), [['DNS', [origin + ':443']]]);
  const policy = rows.ListPolicies.find(p => p.className === 'HeaderModify');
  const headers = JSON.parse(policy.config).headerOpItems;
  assert.ok(headers.some((h: { key: string; value: string }) =>
    h.key === 'X-TeamClu-Origin-Key' && h.value === openOriginKey(scope, serving, env)));
  const firstConsumer = rows.QueryConsumerAuthorizationRules[0].consumerId;

  // Lose the second ACK after the gateway accepted the rule. Only the first
  // lease established ownership of the shared service and route.
  const second = await deploy(ap);
  await assert.rejects(run(async (name, args) => {
    if (name === 'app_api_apig_finish') throw Error('lost ACK');
    return rpc(name, args);
  }), /apig_unconfirmed/);
  assert.equal(rows.QueryConsumerAuthorizationRules.length, 2);
  assert.equal((await repo.getEnvironmentApiGrant(second)).status, 'accepted');
  const published = writes.slice();
  assert.equal(await run(), false, 'unexpired lease must not be stolen');
  await execute(`update amux.app_api_apig_jobs set lease_until=clock_timestamp()-interval '1 second'
    where state='running' and environment_id=:'env';`);
  assert.equal(await run(), true);
  assert.deepEqual(writes, published);
  assert.equal((await repo.getEnvironmentApiGrant(second)).status, 'publication_confirmed');

  const pending = await secret('reset', serving.id);
  env.APP_API_APIG_ADMISSION_ENABLED = 'false';
  const encryptionKey = env.APP_SECRETS_ENCRYPTION_KEY;
  delete env.APP_SECRETS_ENCRYPTION_KEY;
  assert.equal((await repo.revokeEnvironmentApiGrant(second)).status, 'revoking');
  assert.equal(await run(rpc, false), false, 'FC3 cannot acknowledge a DNS withdrawal');
  assert.equal(await run(), true);
  assert.deepEqual(rows.QueryConsumerAuthorizationRules.map(r => r.consumerId), [firstConsumer]);
  assert.equal((await repo.getEnvironmentApiGrant(second)).status, 'revoking');
  await execute(`update amux.app_api_apig_jobs set recheck_after=clock_timestamp()-interval '1 second'
    where not withdrawal and recheck_after is not null and environment_id=:'env';`);
  assert.equal(await run(), true);
  assert.equal((await repo.getEnvironmentApiGrant(second)).status, 'revocation_confirmed');
  assert.equal((await repo.revokeEnvironmentApiGrant(first)).status, 'revoking');
  assert.equal(await run(), true);
  assert.equal((await repo.getEnvironmentApiGrant(first)).status, 'revocation_confirmed');
  env.APP_SECRETS_ENCRYPTION_KEY = encryptionKey;
  await assert.rejects(repo.prepareEnvironmentApiGrant({
    ...target, callerAppId, callerAppEnvironmentId: at, operationId, method: 'GET', path,
  }, randomUUID()), { statusCode: 503 });
  env.APP_API_APIG_ADMISSION_ENABLED = 'true';
  assert.equal(await run(rpc, false), false);
  assert.equal(await run(), false);
  assert.deepEqual(writes.slice(published.length), ['RemoveConsumerAuthorizationRule', 'RemoveConsumerAuthorizationRule']);
  assert.equal(rows.QueryConsumerAuthorizationRules.length, 0);
  assert.ok((await secret('read')).ciphertext === pending.ciphertext);
});
