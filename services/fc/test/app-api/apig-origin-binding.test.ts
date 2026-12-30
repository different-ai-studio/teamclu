import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { runOriginAcceptance } from '../../src/lib/app-environments/apig.js';
import { sealV2 } from '../../src/lib/provisioning/environment-secrets.js';
import { ORIGIN_ENV } from '../fixtures/apps-origin-auth/config.js';
import { servingRow } from './b1-serving-fixture.js';

function fixture(t: TestContext) {
  const { row, scope, env, id } = servingRow(t);
  const { appId, appEnvironmentId, gatewayEnvironmentId } = scope;
  const settings = { ...env, ...ORIGIN_ENV, ALIYUN_ACCOUNT_ID: '123', APPS_FC_ORIGIN_MODE: 'private-trigger-jwt',
    APP_API_APIG_ADMISSION_ENABLED: 'true', APP_API_APIG_CONFIG: JSON.stringify({
      gatewayEnvironmentId, accountId: '123', region: 'cn-hangzhou', instanceId: 'gw', environmentId: 'env', httpApiId: 'api',
      domainIds: { [appEnvironmentId + '.internal.example']: 'dom' }, privateSuffix: 'internal.example',
      privateDnsVerified: true, quotaVerified: true,
    }) };
  const job = { ...scope, attemptId: id, secretId: randomUUID(), credentialRevision: 1, lease: randomUUID() };
  const value = Buffer.alloc(32, 9).toString('base64url');
  const kind = 'app_api_origin_key';
  const secret = { kind, id: job.secretId, app_id: appId, app_environment_id: appEnvironmentId,
    ciphertext: sealV2({ appId, appEnvironmentId, kind }, job.secretId, value, settings),
    credential_revision: 1, encryption_version: 2, revoked_at: null };
  Object.assign(row.material, { originSecret: secret, callers: [] });
  Object.assign(row, { scopedBindings: null, originGatewayEnvironmentId: gatewayEnvironmentId, usesAppCodeDomain: false });
  const events: string[] = [], results: Record<string, unknown>[] = [];
  const state = { writable: true, released: true, exempt: false, current: true, stale: false, drift: false, abort: false, outcome: 'passed' as 'passed'|'failed'|'unknown' };
  const rpc = async (name: string, args: Record<string, unknown>) => {
    switch (name) {
      case 'app_api_origin_next': return { ...job };
      case 'app_api_b1_serving': return structuredClone(row);
      case 'app_api_origin_writing': return state.writable;
      case 'app_api_origin_written': return state.released;
      case 'app_api_origin_current': return state.current;
      case 'app_api_origin_finish': results.push(args); return true;
      default: throw Error('unexpected RPC');
    }
  };
  const run = () => runOriginAcceptance(rpc, settings, AbortSignal.timeout(3000), {
    async verify(live, account, expected, signal, before, env, write) {
      assert.equal(account, '123');
      assert.equal(expected.TEAMCLU_INTERNAL_ORIGIN_KEY, value);
      if (!state.exempt && before) {
        await before();
        if (!await write?.()) throw Error();
        events.push('exempt');
        state.exempt = true;
      }
      return { exempt: state.exempt, triggerId: state.drift ? 'other' : live.triggerId!, endpoint: live.upstreamOrigin };
    },
    async probe({ preflight, originKey, appEnvironmentId: te }) {
      assert.equal(te, appEnvironmentId);
      assert.equal(originKey, value);
      events.push(preflight ? 'HS256' : 'no-jwt');
      if (state.stale) row.snapshot.bindingRevision = '9';
      if (state.abort) state.current = false;
      if (state.outcome === 'passed') return { status: 'passed', failure: null };
      if (state.outcome === 'unknown') return { status: 'unknown', failure: 'unavailable' };
      return { status: 'failed', failure: 'public' };
    },
  });
  return { rpc, value, settings, job, row, secret, state, events, results, run };
}

test('zero grants: use the verified serving deployment, preflight before exemption then test without JWT', async t => {
  const f = fixture(t);
  await f.run();
  assert.deepEqual(f.events, ['HS256','exempt','no-jwt']);
  assert.equal(f.results[0]?.p_status, 'passed');
  assert.equal(f.results[0]?.p_lease, f.job.lease);
  assert.ok(!JSON.stringify(f.results).includes(f.secret.ciphertext));
});

test('invalid scope, superseded attempt, binding drift and mismatched key never reach the trigger', async t => {
  for (const change of ['app','env','attempt','gateway','revision','secret','seal','unverified','unlisted']) {
    const f = fixture(t);
    if (change === 'unlisted') {
      const config = JSON.parse(f.settings.APP_API_APIG_CONFIG);
      config.domainIds = { [randomUUID() + '.internal.example']: 'another' };
      f.settings.APP_API_APIG_CONFIG = JSON.stringify(config);
    }
    if (change === 'app') f.job.appId = randomUUID();
    if (change === 'env') f.job.appEnvironmentId = randomUUID();
    if (change === 'attempt') f.job.attemptId = f.row.latestAttemptId;
    if (change === 'gateway') Object.assign(f.row, { originGatewayEnvironmentId: randomUUID() });
    if (change === 'revision') f.row.snapshot.bindingRevision = '2';
    if (change === 'secret') f.secret.credential_revision++;
    if (change === 'seal') f.row.deployment.artifactDigest = 'bad';
    if (change === 'unverified') f.row.deployment.verifiedId = randomUUID();
    await f.run();
    assert.deepEqual(f.events, [], change);
    assert.notEqual(f.results[0]?.p_status, 'passed');
  }
});

test('unknown and failed preflight keep HS256 unchanged; revoked lease or redeploy invalidates preflight', async t => {
  for (const change of ['unknown','failed','abort','stale'] as const) {
    const f = fixture(t);
    if (change === 'abort' || change === 'stale') f.state[change] = true;
    else f.state.outcome = change;
    await f.run();
    assert.deepEqual(f.events, ['HS256'], change);
    assert.notEqual(f.results[0]?.p_status, 'passed');
    if (change === 'failed' || change === 'unknown') assert.equal(f.results[0]?.p_status, change);
    if (change === 'abort') assert.equal(f.results.length, 0);
  }
});

test('already exempt update is checked without JWT, failed recheck never modifies routes', async t => {
  const f = fixture(t);
  f.state.exempt = true;
  f.state.outcome = 'failed';
  await f.run();
  assert.deepEqual(f.events, ['no-jwt']);
  assert.equal(f.results[0]?.p_status,'failed');
  f.state.drift = true;
  await f.run();
  assert.deepEqual(f.events, ['no-jwt']);
  assert.notEqual(f.results[1]?.p_status, 'passed');
});

test('disabled admission or absent private mode cannot claim a provider', async () => {
  for (const settings of [{}, { APP_API_APIG_ADMISSION_ENABLED: 'true' }]) {
    let called = false;
    await runOriginAcceptance(async () => { called = true; },settings,AbortSignal.timeout(100));
    assert.equal(called,false);
  }
});

test('worker and FC adapter perform two distinct health checks around the single exemption', async t => {
  const { makeFcOps } = await import('../../src/lib/app-platform/aliyun/fc.js');
  const { setAppPlatformForTests } = await import('../../src/lib/app-platform/index.js');
  const { originJwks, ORIGIN_VERSION_CLAIM_MAPPING, readAppsOriginAuthConfig } = await import('../../src/lib/apps-origin-auth.js');
  const { originDenial } = await import('../../src/lib/app-api/origin-health.js');
  const { rpc, value, job, row, results, settings } = fixture(t);
  const region = 'cn-hangzhou';
  const env = { ...settings, APPS_REGION: region, APPS_PUBLIC_DOMAIN: 'apps.example.com' };
  const originAuth = readAppsOriginAuthConfig(env);
  const { buildScopedDeployment } = await import('../../src/lib/app-api/deploy-receipt.js');
  const expected = buildScopedDeployment({ ...job, teamId: row.snapshot.teamId, revision: row.deployment.artifactDigest },
    [], [], env, [], (row.material as any).originSecret);
  const fn = { functionName: row.fcFunctionName, functionId: row.receipt.functionId,
    functionArn: 'acs:fc:' + region + ':123:functions/' + row.fcFunctionName, codeChecksum: '457',
    environmentVariables: { ...expected, TEAMCLU_DEPLOY_MARKER: row.receipt.deployMarker } };
  const config = { authType: 'jwt', disableURLInternet: true, methods: ['GET','POST','PUT','DELETE','HEAD','OPTIONS','PATCH'],
    authConfig: { JWKS: originJwks(originAuth, job.appId), TokenLookup: 'header:X-Teamclu-Origin-Authorization:Bearer ',
      ClaimPassBy: ORIGIN_VERSION_CLAIM_MAPPING } };
  const trigger = { triggerId: row.triggerId, triggerName: 'http', triggerType: 'http', targetArn: fn.functionArn,
    qualifier: 'LATEST', status: 'Enabled', httpTrigger: { urlIntranet: row.upstreamOrigin } };
  const steps: string[] = [];
  const client = {
    getTriggerWithOptions: async () => ({ body: { ...trigger, triggerConfig: JSON.stringify(config) } }),
    listTriggersWithOptions: async () => ({ body: { triggers: [trigger] } }),
    listCustomDomainsWithOptions: async () => ({ body: { customDomains: [] } }),
    updateTriggerWithOptions: async (_name: string, _trigger: string, request: any) => {
      steps.push('write');
      Object.assign(config, JSON.parse(request.body.triggerConfig));
    },
  };
  const ops = makeFcOps(client, { bucket: 'fixture', role: undefined, region, originAuth });
  setAppPlatformForTests(() => ({ platform: { region, compute: { ops: () => ops, getFunction: async () => fn } } } as any));
  t.after(() => setAppPlatformForTests(null));
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const key = headers.get('x-teamclu-origin-key');
    const jwt = headers.has('x-teamclu-origin-authorization');
    if (new URL(url).origin !== row.upstreamOrigin) {
      steps.push(key || jwt ? 'leak' : 'public');
      return new Response(null, { status: 404, headers: { 'x-teamclu-internal-denial': originDenial(job.appId, job.appEnvironmentId) } });
    }
    steps.push((jwt ? 'jwt-' : '') + (!key ? 'missing' : key === value ? 'correct' : 'wrong'));
    return Response.json(key === value ? { status: 'ok' } : {}, { status: key === value ? 200 : 401,
      headers: { 'x-teamclu-origin-health': 'v1' } });
  });
  await runOriginAcceptance(rpc, env, AbortSignal.timeout(5000));

  assert.deepEqual(steps, ['public','jwt-missing','jwt-wrong','jwt-correct','write','public','missing','wrong','correct']);
  assert.equal(results[0]?.p_status, 'passed');
});

test('lost write reservation or unconfirmed release cannot attest acceptance', async t => {
  for (const key of ['writable', 'released'] as const) {
    const f = fixture(t);
    f.state[key] = false;
    await f.run();
    assert.deepEqual(f.events, key === 'writable' ? ['HS256'] : ['HS256', 'exempt']);
    assert.equal(f.results[0]?.p_status, 'unknown');
  }
});
