import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createApigClient } from '../../src/lib/app-api/apig-client.js';
import { runApigOnce } from '../../src/lib/app-api/apig-controller.js';
import { startAppApiControllers } from '../../src/lib/app-api/controller-startup.js';
import { readStageOneManagementConfig } from '../../src/lib/app-api/stage-one.js';
import { registerApiCatalog } from '../../src/lib/routes/app-api-catalog.js';
import { registerApiRequests } from '../../src/lib/routes/app-api-requests.js';
import { fixture } from './apig-fixture.js';

const gatewayEnvironmentId = randomUUID(), targetAppEnvironmentId = randomUUID();
const host = targetAppEnvironmentId + '.internal.example';
const config = { gatewayEnvironmentId, instanceId: 'gw', httpApiId: 'api', environmentId: 'env',
  accountId: '123', region: 'cn-hangzhou', domainIds: { [host]: 'dom' },
  privateSuffix: 'internal.example', privateDnsVerified: true, quotaVerified: true };

for (const state of ['migrating', 'cut-over']) {
  test(`${state}: revoke then rollback requires current evidence on every gateway`, async () => {
    const gateway = fixture(host);
    const path = '/internal/api/v1/items';
    const job = { gatewayEnvironmentId, targetAppEnvironmentId, reservationId: randomUUID(), jobId: randomUUID(),
      edgeId: randomUUID(), revision: '2', teamId: randomUUID(), callerAppId: randomUUID(),
      callerAppEnvironmentId: randomUUID(), targetAppId: randomUUID(), operationId: randomUUID(),
      method: 'GET', path, withdrawal: true, instanceId: 'gw',
      namespace: { accountId: '123', region: 'cn-hangzhou', environmentId: 'env', httpApiId: 'api' },
      routeKey: [gatewayEnvironmentId, targetAppEnvironmentId, 'GET', path].join(':'),
      consumerId: null, ruleId: null, routeId: null, serviceId: null };
    // Seed a real rule, including the case where its creation receipt was lost.
    await createApigClient(config, gateway.call).grant({ ...job, current: async () => true, apiKey: 'x'.repeat(43),
      route: { gatewayEnvironmentId, targetAppEnvironmentId, method: 'GET', path, host, routeKey: job.routeKey,
        backend: { region: config.region, accountId: '123', functionName: 'provider', qualifier: '4', serviceTls: 'SIMPLE' } } });
    const beforeRevoke = gateway.writes.length;
    let confirmed = state === 'cut-over', finishes = 0;
    const run = () => runApigOnce({ config, owner: randomUUID(), call: gateway.call, rpc: async (name, args) => {
      if (name === 'app_api_apig_next') return { ...job, lease: randomUUID() };
      if (name === 'app_api_apig_current') return !args.p_check_withdrawal || confirmed;
      assert.equal(name, 'app_api_apig_finish');
      finishes++;
      return true;
    } });
    if (confirmed) assert.equal(await run(), true);
    else await assert.rejects(run(), /apig_unconfirmed/);
    assert.equal(gateway.rows.QueryConsumerAuthorizationRules.length, 0, 'old uncertainty must not delay APIG removal');
    const before = finishes;
    confirmed = false; // rollback invalidates a previously current Kong generation
    await assert.rejects(run(), /apig_unconfirmed/);
    assert.equal(finishes, before);
    confirmed = true;
    assert.equal(await run(), true);
    assert.deepEqual(gateway.writes.slice(beforeRevoke), ['RemoveConsumerAuthorizationRule']);
  });
}

test('retirement keeps catalog discovery and withdrawal without starting workers or granting access', () => {
  const env = { APP_API_GATEWAY_ENVIRONMENT_ID: gatewayEnvironmentId, APP_API_CATALOG_ACCESS_ENABLED: 'false' };
  const management = readStageOneManagementConfig(env);
  assert.ok(management?.controllerUnavailable);
  assert.equal(startAppApiControllers(env), null);
  const routes = new Set<string>();
  const router = Object.fromEntries(['get', 'post', 'delete'].map(method =>
    [method, (path: string) => routes.add(method + ' ' + path)]));
  registerApiCatalog(router, management);
  registerApiRequests(router, management);
  assert.ok(routes.has('get /v1/teams/:teamId/api-catalog'));
  assert.ok([...routes].some(r => r.startsWith('delete ') && r.endsWith('/grants/:callerId')));
  assert.ok(![...routes].some(r => r.startsWith('post ') && /\/(grants|bind)$/.test(r)));
});

test('retired gateway starts no worker and never claims a Kong job', async () => {
  const calls: string[] = [];
  const rpc = async (name: string) => { calls.push(name); return null; };
  assert.equal(startAppApiControllers({}, rpc), null);
  assert.throws(() => startAppApiControllers({ APP_API_DIRECT_KONG_ENABLED: 'true' }, rpc), /retired/);
  assert.throws(() => startAppApiControllers({ APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'true' }, rpc), /retired/);
  assert.deepEqual(calls, []);
  const stop = startAppApiControllers({ APP_API_APIG_CONFIG: JSON.stringify(config) }, rpc);
  assert.ok(stop);
  await stop();
  assert.deepEqual(calls.sort(), ['app_api_apig_exit_next', 'app_api_apig_next', 'app_api_apig_origin_next']);
});

test('FC3 rollback cannot republish a revoked route with confirmed or unacknowledged DNS history', async () => {
  const path = '/internal/api/v1/items';
  const routeKey = [gatewayEnvironmentId, targetAppEnvironmentId, 'GET', path].join(':');
  const gateway = fixture(host);
  const client = createApigClient(config, gateway.call);
  const input = {
    gatewayEnvironmentId, instanceId: 'gw', callerAppEnvironmentId: randomUUID(), reservationId: randomUUID(),
    routeKey, consumerId: null, ruleId: null, routeId: null, serviceId: null, current: async () => true,
    apiKey: randomBytes(32).toString('base64url'),
    route: { gatewayEnvironmentId, targetAppEnvironmentId, method: 'GET', path, host, routeKey,
      backend: { region: config.region, accountId: '123', functionName: 'provider', qualifier: '4', serviceTls: 'SIMPLE' as const } },
  };
  const ids = await client.grant(input);
  await client.revoke({ ...input, ...ids });
  const writes = gateway.writes.slice();
  const origin = { endpoint: 'https://prod.cn-hangzhou-vpc.fcapp.run', attemptId: randomUUID(),
    appId: randomUUID(), appEnvironmentId: targetAppEnvironmentId, triggerId: 'private', functionName: 'provider',
    secretId: randomUUID(), credentialRevision: 1, specVersion: 1, bindingRevision: '2' };
  for (const history of [{ previousOrigin: origin }, { previousPendingOrigins: [origin] }]) {
    await assert.rejects(client.grant({ ...input, ...history }), /apig_conflict/);
    assert.deepEqual(gateway.writes, writes);
    assert.equal(gateway.rows.QueryConsumerAuthorizationRules.length, 0);
  }
});
