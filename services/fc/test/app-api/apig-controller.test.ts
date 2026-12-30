import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import test from 'node:test';
import { readApigConfig, runApigOnce } from '../../src/lib/app-api/apig-controller.js';
import { makeB1GrantRepo } from '../../src/lib/app-api/b1-runtime.js';
import { sealV2, openScoped } from '../../src/lib/provisioning/environment-secrets.js';
import { fixture } from './apig-fixture.js';

const targetAppEnvironmentId = randomUUID(), gatewayEnvironmentId = randomUUID(), teamId = randomUUID();
const host = targetAppEnvironmentId + '.internal.example';
const config = { gatewayEnvironmentId, instanceId: 'gw', httpApiId: 'api', environmentId: 'env',
  accountId: '123', region: 'cn-hangzhou', domainIds: { [host]: 'dom' },
  privateSuffix: 'internal.example', privateDnsVerified: true, quotaVerified: true };
const env = { APP_SECRETS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  APP_API_APIG_CONFIG: JSON.stringify(config), APP_API_APIG_ADMISSION_ENABLED: 'true' };
const operation = { targetAppEnvironmentId, targetAppId: randomUUID(), operationId: randomUUID(),
  method: 'GET', path: '/internal/api/v1/check' };

function work(gateway = fixture(host), dns = false) {
  const callerAppId = randomUUID(), callerAppEnvironmentId = randomUUID(), secretId = randomUUID();
  const edge = { ...operation, callerAppId, callerAppEnvironmentId, gatewayEnvironmentId, teamId };
  const scope = { appId: callerAppId, appEnvironmentId: callerAppEnvironmentId,
    kind: 'app_api_caller:' + gatewayEnvironmentId + ':' + callerAppId + ':v1' };
  const context = { ...edge, callerDeploymentId: randomUUID(), targetDeploymentId: randomUUID(), gatewaysReady: false, apigReady: true,
    callerIdentity: { gatewayEnvironmentId, ...scope, teamId, role: 'caller', reservationId: randomUUID(), secretId, revision: 1 } };
  const material = { secret: { id: secretId, app_id: callerAppId, app_environment_id: callerAppEnvironmentId,
    kind: scope.kind, credential_revision: 1, revoked_at: null, encryption_version: 2,
    ciphertext: sealV2(scope, secretId, randomBytes(32).toString('base64url'), env) },
    backend: { accountId: '123', region: 'cn-hangzhou', functionName: 'provider', qualifier: '4',
      teamId, appId: edge.targetAppId, appEnvironmentId: targetAppEnvironmentId, deploymentId: context.targetDeploymentId } };
  const job = { ...edge, context, reservationId: context.callerIdentity.reservationId, edgeId: randomUUID(), jobId: randomUUID(), lease: randomUUID(), revision: '9007199254740993',
    namespace: { accountId: '123', region: 'cn-hangzhou', environmentId: 'env', httpApiId: 'api' },
    withdrawal: false, instanceId: 'gw', routeKey: [gatewayEnvironmentId,targetAppEnvironmentId,'GET',edge.path].join(':'),
    ruleId: null, serviceId: null, consumerId: null, routeId: null };
  const state = { actions: [] as string[], available: true, current: true, ack: true, repairs: 0, finishes: [] as Record<string,unknown>[] };
  async function rpc(name: string, args: Record<string,unknown>) {
    if (name === (dns ? 'app_api_apig_origin_next' : 'app_api_apig_next')) {
      assert.equal(args.p_gateway, gatewayEnvironmentId);
      if (!state.available) return null;
      state.available = false;
      return structuredClone(job);
    }
    state.actions.push(name);
    assert.equal(args.p_job, job.jobId);
    if (name === 'app_api_apig_repair') { state.repairs++; return true; }
    assert.equal(args.p_revision, job.revision);
    assert.equal(args.p_lease, job.lease);
    if (name === 'app_api_apig_current') return state.current;
    if (name === 'app_api_apig_material') { assert.equal(job.withdrawal, false); return material; }
    assert.equal(name, 'app_api_apig_finish');
    state.finishes.push(args);
    return state.ack;
  }
  const run = (settings = config) => runApigOnce({ dns, config: settings, env, rpc, owner: randomUUID(), call: request => {
    state.actions.push(request.action);
    return gateway.call(request);
  } });
  function retry(withdrawal = false, settings = config) {
    job.lease = randomUUID();
    job.withdrawal = withdrawal;
    state.available = state.current = state.ack = true;
    return run(settings);
  }
  return { gateway, state, material, job, run, retry };
}

test('one claimant, restart after lost ACK reuses the same rule without a second write', async () => {
  const { run, retry, gateway, state } = work();
  state.ack = false;
  const results = await Promise.allSettled([run(),run()]);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  assert.ok(results.some(r => r.status === 'fulfilled' && r.value === false));
  assert.equal(state.repairs, 1);
  const before = gateway.writes.slice();
  assert.equal(await retry(), true);
  assert.deepEqual(gateway.writes, before);
  assert.equal(state.finishes[1].p_rule, 'rule');
  assert.match(String(state.finishes[1].p_hash), /^[a-f0-9]{64}$/);
});

test('restart in a different namespace cannot confirm absence when a grant lost its ID receipt', async () => {
  const { state, gateway, run, retry, job } = work();
  state.ack = false;
  await assert.rejects(run(), /apig_unconfirmed/);
  assert.equal(gateway.rows.QueryConsumerAuthorizationRules.length, 1);
  assert.equal(job.ruleId, null);
  state.actions.length = 0;
  for (const changed of [{ httpApiId: 'other' }, { environmentId: 'other' }, { accountId: '456' },
    { region: 'cn-beijing' }, { instanceId: 'other' }]) {
    for (const withdrawal of [true, false]) {
      await assert.rejects(retry(withdrawal, { ...config, ...changed }), /apig_unconfirmed/);
      assert.deepEqual(state.actions, []);
    }
  }
  assert.equal(state.finishes.length, 1);
  assert.equal(await retry(true), true);
  assert.equal(gateway.rows.QueryConsumerAuthorizationRules.length, 0);
  assert.equal(state.finishes[1].p_rule, null);
});

test('withdrawal rejects a missing namespace or a claim for another gateway before any lookup', async () => {
  for (const changed of [{ namespace: null }, { gatewayEnvironmentId: randomUUID() }]) {
    const { job, state, retry } = work();
    Object.assign(job, changed);
    await assert.rejects(retry(true), /apig_unconfirmed/);
    assert.deepEqual(state.actions, []);
  }
});

test('withdraw one caller, then the last, keeping API key authentication and the shared route', async () => {
  const a = work(), b = work(a.gateway);
  await a.run();
  await b.run();
  const { rows } = a.gateway;
  assert.equal(rows.QueryConsumerAuthorizationRules.length, 2);
  assert.equal(await a.retry(true), true);
  assert.deepEqual(rows.QueryConsumerAuthorizationRules.map(r => r.consumerId), ['cs1']);
  assert.equal(await b.retry(true), true);
  assert.equal(rows.QueryConsumerAuthorizationRules.length, 0);
  assert.equal(rows.ListHttpApiRoutes.length, 1);
  assert.deepEqual(JSON.parse(rows.ListPolicies.find(p => p.className === 'Authentication').config),
    { authenticationType: 'Apikey', enable: true });
  assert.equal(b.state.finishes[1].p_rule, null);
});

test('late grant after revoke requests repair, stale lease before mutation cannot write', async () => {
  const { state, gateway, run, retry } = work();
  state.current = false;
  await assert.rejects(run());
  assert.deepEqual(gateway.writes, []);
  gateway.settings.mutate = () => {
    if (gateway.rows.QueryConsumerAuthorizationRules.length) state.current = false;
  };
  await assert.rejects(retry());
  assert.equal(state.repairs, 1);
  assert.equal(state.finishes.length, 0);
  assert.equal(await retry(true), true);
  assert.equal(gateway.rows.QueryConsumerAuthorizationRules.length, 0);
});

test('mismatched evidence or route, stale material and unavailable readback never ACK', async () => {
  for (const change of [
    w => w.job.context.apigReady = false, w => w.job.context.callerAppId = randomUUID(), w => w.material.backend.deploymentId = randomUUID(),
    w => w.material.backend.accountId = '789', w => w.material.backend.qualifier = 'LATEST',
    w => w.material.secret.credential_revision++, w => w.material.secret.encryption_version = 1,
    w => w.job.path += '/other', w => w.job.instanceId = 'other',
    w => w.gateway.settings.deny = 'ListServices',
  ]) {
    const w = work();
    change(w);
    await assert.rejects(w.run(), /apig_unconfirmed/);
    assert.deepEqual(w.gateway.writes, []);
    assert.deepEqual(w.state.finishes, []);
  }
});

test('authenticated RPC seals a scoped candidate and keeps revocation available with admission off', async () => {
  const user = randomUUID(), edgeId = randomUUID(), callerAppId = randomUUID(), callerAppEnvironmentId = randomUUID();
  const input = { ...operation, path: '/internal/api/v2/check', callerAppId, callerAppEnvironmentId };
  const { targetAppId, targetAppEnvironmentId, ...p_input } = input;
  const calls = [];
  const settings = { ...env };
  const repo = makeB1GrantRepo(async () => ({ data: { user: { id: user } } }), async (name, args) => {
    calls.push({name, args});
    return { edgeId, status: args.p_action === 'grant' ? 'pending_deployment' : 'revocation_confirmed' };
  }, settings);
  assert.equal((await repo.prepareEnvironmentApiGrant(input, edgeId)).status, 'pending_deployment');
  const {p_ciphertext,p_secret,...rest} = calls[0].args;
  const common = { p_target: targetAppId, p_te: targetAppEnvironmentId, p_edge: edgeId, p_user: user };
  assert.equal(calls[0].name,'app_api_apig_manage');
  assert.deepEqual(rest,{...common,p_action:'grant',p_gateway:gatewayEnvironmentId,p_input});
  const kind = 'app_api_caller:' + gatewayEnvironmentId + ':' + callerAppId + ':v1';
  assert.match(openScoped({ appId:callerAppId,appEnvironmentId:callerAppEnvironmentId,kind },{
    id:p_secret,app_id:callerAppId,app_environment_id:callerAppEnvironmentId,kind,ciphertext:p_ciphertext,
    credential_revision:1,encryption_version:2,revoked_at:null },env), /^[A-Za-z0-9_-]{43}$/);
  settings.APP_API_APIG_ADMISSION_ENABLED = 'false';
  await assert.rejects(repo.prepareEnvironmentApiGrant(input,edgeId),{statusCode:503});
  const key = { targetAppId, targetAppEnvironmentId, edgeId };
  assert.equal((await repo.revokeEnvironmentApiGrant(key)).status, 'revocation_confirmed');
  assert.deepEqual(calls[1].args,{...common,p_action:'revoke',p_gateway:null,p_input:null,p_secret:null,p_ciphertext:null});
});

test('worker defaults off, rejects conflicting gateways, drains queued work with admission disabled', async () => {
  const { startAppApiControllers } = await import('../../src/lib/app-api/controller-startup.js');
  assert.equal(startAppApiControllers({}), null);
  for (const settings of [
    { ...env, APP_API_DIRECT_KONG_ENABLED: 'true', APP_API_GATEWAY_ENVIRONMENT_ID: gatewayEnvironmentId },
    { ...env, APP_API_APIG_CONFIG: JSON.stringify({ ...config, privateDnsVerified: false }) },
    { APP_API_APIG_ADMISSION_ENABLED: 'true' },
  ]) assert.throws(() => startAppApiControllers(settings), /Invalid APIG/);
  let claims = 0, dnsClaims = 0;
  const stop = startAppApiControllers({ ...env, APP_API_APIG_ADMISSION_ENABLED: 'false' }, async name => {
    if (name === 'app_api_apig_next') claims++;
    if (name === 'app_api_apig_origin_next') dnsClaims++;
    return null;
  });
  assert.ok(stop);
  await stop();
  assert.equal(claims, 1);
  assert.equal(dnsClaims, 1);
});

test('production grant and revoke use service PostgREST without a database URL or client actor', async t => {
  const previous = process.env;
  process.env = { SUPABASE_URL: 'https://platform.invalid', SUPABASE_SERVICE_ROLE_KEY: 'local-key' };
  t.after(() => { process.env = previous; });
  const user = randomUUID(), edgeId = randomUUID();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const args = JSON.parse(init.body);
    calls.push([String(url), new Headers(init.headers).get('content-profile'), args.p_action, args.p_user]);
    return Response.json({ edgeId, status: args.p_action === 'grant' ? 'pending_deployment' : 'revoking' });
  });
  const repo = makeB1GrantRepo(async () => ({ data: { user: { id: user } } }), undefined, env);
  const input = { ...operation, callerAppId: randomUUID(), callerAppEnvironmentId: randomUUID() };
  await repo.prepareEnvironmentApiGrant(input, edgeId);
  await repo.revokeEnvironmentApiGrant({ ...operation, edgeId });
  assert.deepEqual(calls, ['grant','revoke'].map(action =>
    ['https://platform.invalid/rest/v1/rpc/app_api_apig_manage', 'amux', action, user]));
});

test('APIG reconciles and withdraws an unversioned literal path through the client', async () => {
  const { job, run, retry, state } = work();
  job.path = job.context.path = '/internal/api/check';
  job.routeKey = [gatewayEnvironmentId, targetAppEnvironmentId, 'GET', job.path].join(':');
  assert.equal(await run(), true);
  assert.equal(state.finishes[0].p_rule, 'rule');
  assert.equal(await retry(true), true);
});

const originHost = 'demo.cn-hangzhou-vpc.fcapp.run';
const dnsConfig = { ...config, originDomainIds: { [originHost]: 'dom' } };
function dnsWork() {
  const f = work(fixture(originHost), true);
  const scope = { appId: operation.targetAppId, appEnvironmentId: targetAppEnvironmentId, kind: 'app_api_origin_key' };
  const key = randomBytes(32).toString('base64url');
  const secretId = randomUUID();
  const originSecret = { id: secretId, app_id: scope.appId, app_environment_id: scope.appEnvironmentId,
    kind: scope.kind, credential_revision: 2, revoked_at: null, encryption_version: 2,
    ciphertext: sealV2(scope, secretId, key, env) };
  const backend = { sourceType: 'DNS', endpoint: 'https://' + originHost, triggerId: 'tr-1',
    functionName: 'provider', appEnvironmentId: targetAppEnvironmentId,
    attemptId: f.job.context.targetDeploymentId, bindingRevision: '42' };
  const originBinding = { ...backend, appId: scope.appId, secretId, credentialRevision: 2, specVersion: 1 };
  Object.assign(f.material, { originSecret, backend });
  Object.assign(f.job.context, { originBinding });
  Object.assign(f.job, { previousOrigin: null, previousPendingOrigins: [], previousQualifier: null });
  return { ...f, key, originSecret, backend, originBinding };
}

test('DNS lease binds environment, trigger, deployment, revision and origin credential before any cloud operation', async () => {
  for (const change of ['appId','appEnvironmentId','endpoint','triggerId','attemptId','bindingRevision','secretId',
    'credentialRevision','functionName','specVersion','domain','public','revoked']) {
    const f = dnsWork();
    if (change === 'revoked') Object.assign(f.originSecret, { revoked_at: 'now' });
    else if (change === 'public') f.originBinding.endpoint = f.backend.endpoint = 'https://demo.cn-hangzhou.fcapp.run';
    else if (change !== 'domain') Object.assign(f.originBinding, { [change]: randomUUID() });
    await assert.rejects(f.run(change === 'domain' ? config : dnsConfig), /apig_unconfirmed/);
    assert.deepEqual(f.state.actions, ['app_api_apig_material'], change);
    assert.equal(f.state.finishes.length, 0);
  }
});

test('DNS cannot share a domain ID across two environments or two upstream hosts', () => {
  const parse = (overrides: object) => readApigConfig({ APP_API_APIG_CONFIG: JSON.stringify({ ...dnsConfig, ...overrides }) });
  assert.deepEqual(parse({}), dnsConfig);
  for (const overrides of [
    { domainIds: { ...config.domainIds, [randomUUID() + '.internal.example']: 'dom' } },
    { originDomainIds: { ...dnsConfig.originDomainIds, ['b.cn-hangzhou-vpc.fcapp.run']: 'dom' } },
    { originDomainIds: { 'demo.cn-hangzhou.fcapp.run': 'dom' } },
    { originDomainIds: { [originHost]: 'other' } },
  ]) assert.throws(() => parse(overrides));
});

test('DNS publication recovers lost ACK and revokes without opening the reset credential', async () => {
  const f = dnsWork();
  f.state.ack = false;
  await assert.rejects(f.run(dnsConfig), /apig_unconfirmed/);
  assert.equal(f.gateway.rows.QueryConsumerAuthorizationRules.length, 1);
  const writes = [...f.gateway.writes];
  assert.equal(await f.retry(false, dnsConfig), true);
  assert.deepEqual(f.gateway.writes, writes);
  f.originSecret.ciphertext = 'unavailable';
  Object.assign(f.job, { previousOrigin: f.originBinding, context: null });
  assert.equal(await f.retry(true, dnsConfig), true);
  assert.equal(f.gateway.rows.QueryConsumerAuthorizationRules.length, 0);
  assert.equal(f.gateway.rows.ListServices.length, 1);
  assert.ok(!JSON.stringify(f.state).includes(f.key));
});

test('DNS invalidation during policy setup prevents caller access and schedules repair', async () => {
  const f = dnsWork();
  f.gateway.settings.mutate = () => {
    if (f.gateway.rows.ListPolicies.some(p => p.className === 'Authentication')) f.state.current = false;
  };
  await assert.rejects(f.run(dnsConfig), /apig_unconfirmed/);
  assert.equal(f.state.repairs, 1);
  assert.equal(f.state.finishes.length, 0);
  assert.equal(f.gateway.rows.QueryConsumerAuthorizationRules.length, 0);
  assert.equal(f.gateway.rows.ListPolicies.some(p => p.className === 'HeaderModify'), false);
  assert.ok(!JSON.stringify(f.gateway.rows).includes(f.key));
});
