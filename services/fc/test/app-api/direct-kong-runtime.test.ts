import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { jwtVerify } from 'jose';
import { validatePublicKeyMetadata } from '../../src/lib/app-api/public-keys.js';
import { readDirectKongDeployment } from '../../src/lib/supabase-repo/app-api-kong-controller.js';
import { createServiceRoleClient } from '../../src/lib/supabase.js';
import { originJwks } from '../../src/lib/apps-origin-auth.js';
import { createOriginRefresh, startDirectKongRuntime } from '../../src/lib/app-api/direct-kong-runtime.js';

const environmentId = '84e6a790-f9ff-47e5-926b-a7c977bd0b37';
const targetAppId = '3bfbd199-a447-4f56-888a-b5b838211225';
const originHost = 'a-gsfngsg-ngsaclkhth.cn-hangzhou-vpc.fcapp.run';
const endpoint = 'https://' + originHost;
const admin = 'http://dev-apps-internal-kong-admin.teamclu-dev.svc.cluster.local:8001';
const config = { activeKey: { version: 'v1', masterKey: randomBytes(32) }, routeDomain: 'example.com' };
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = { environmentId, teamId: randomUUID(), appId: targetAppId, keyId: targetAppId + '-v1',
  revision: 1, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const deployment = { key, attemptId: randomUUID(), endpoint, profile: null,
  target: { appId: targetAppId, fcFunctionName: 'target', slug: 'target' } };

test('runtime is off by default and rejects unsafe enabling before polling', () => {
  assert.equal(startDirectKongRuntime({}), null);
  assert.throws(() => startDirectKongRuntime({ APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'true' }), /configuration/);
  assert.equal(startDirectKongRuntime({ APP_API_DIRECT_KONG_ENABLED: 'false' }), null);
  const env = {
    APP_API_DIRECT_KONG_ENABLED: 'true', APP_API_STAGE_ONE_ENABLED: 'true',
    APP_API_STAGE_ONE_APP_ALLOWLIST: '2599f935-4f70-4090-9a2a-71fa42362699,' + targetAppId,
    APP_API_GATEWAY_ENVIRONMENT_ID: environmentId, APP_API_DIRECT_KONG_ADMIN_ORIGIN: admin,
    APP_API_DIRECT_KONG_INVENTORY: JSON.stringify({ [targetAppId]: { upstreamOrigin: endpoint, gatewayHost: 'dev.test' } }),
  };
  for (const invalid of [{ APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'true' }, { APP_API_GATEWAY_ENVIRONMENT_ID: randomUUID() },
    { APP_API_DEPLOYMENT_RECEIPT_HANDOFF_PORT: '8888' }, { APP_API_STAGE_ONE_APP_ALLOWLIST: targetAppId },
    { APP_API_DIRECT_KONG_INVENTORY: '{}' }]) {
    assert.throws(() => startDirectKongRuntime({ ...env, ...invalid }), /configuration/);
  }
});

function setup(mode = '') {
  const events: string[] = [];
  let reads = 0;
  const refresh = createOriginRefresh({
    async canRefresh() { return mode !== 'partial revocation pending'; },
    async readDeployment() {
      reads++;
      if (mode === 'revoked' || (mode === 'race' && reads === 2)) return null;
      if (mode === 'wrong origin') return { ...deployment, endpoint: 'https://other.invalid' };
      return deployment;
    },
    originConfig: () => config,
    async verifyOrigin(url, target, auth, region) {
      events.push('verify');
      assert.equal(url, endpoint);
      assert.equal(target.fcFunctionName, 'target');
      assert.equal(auth, config);
      assert.equal(region, 'cn-hangzhou');
      if (mode === 'drift') throw Error('provider drift');
    },
    async send(url, init) {
      const body = JSON.parse(String(init?.body));
      assert.equal(init?.method, 'POST');
      assert.equal(init.redirect, 'error');
      assert.equal(body.environmentId, environmentId);
      assert.equal(body.targetAppId, targetAppId);
      if (url === admin + '/teamclu/signing-proof') {
        events.push('proof');
        assert.deepEqual(Object.keys(body).sort(), ['challenge', 'environmentId', 'targetAppId']);
        const nonce = mode === 'replay' ? randomUUID() : body.challenge;
        const message = ['teamclu-kong-proof-v1', environmentId, targetAppId, nonce].join('\n');
        return Response.json({ signature: sign('sha256', Buffer.from(message), privateKey).toString('base64url') });
      }
      events.push('upload');
      assert.equal(url, admin + '/teamclu/origin-token');
      assert.deepEqual(Object.keys(body).sort(), ['environmentId', 'originHost', 'targetAppId', 'token']);
      assert.equal(body.originHost, originHost);
      const { payload } = await jwtVerify(body.token, Buffer.from(originJwks(config, targetAppId).keys[0].k, 'base64url'),
        { algorithms: ['HS256'] });
      assert.equal(payload.originHost, originHost);
      assert.equal(payload.appId, targetAppId);
      assert.equal(payload.exp! - payload.iat!, 60);
      return Response.json({ ok: true }, { status: mode === 'conflict' ? 409 : 200 });
    },
  });
  return { refresh, events };
}

test('pre-open and periodic refresh require a fresh key proof and verified trigger before native upload', async () => {
  const { refresh, events } = setup();
  await refresh([]);
  assert.deepEqual(events, []);
  await refresh([key]);
  await refresh();
  assert.deepEqual(events, ['verify', 'proof', 'upload', 'verify', 'proof', 'upload']);
});

test('missing grant skips periodic refresh and blocks a pending open', async () => {
  const { refresh, events } = setup('revoked');
  await refresh();
  await assert.rejects(refresh([key]));
  assert.deepEqual(events, []);
});

test('wrong snapshot, trigger, stale receipt, replay or rejected upload prevent opening', async () => {
  for (const mode of ['wrong key', 'wrong origin', 'race', 'drift', 'replay', 'conflict']) {
    const { refresh, events } = setup(mode);
    await assert.rejects(refresh([mode === 'wrong key' ? { ...key, teamId: randomUUID() } : key]));
    assert.equal(events.includes('upload'), mode === 'conflict', mode);
  }
});

function mockDatabase(t: TestContext) {
  const restore = { ...process.env };
  process.env.SUPABASE_URL = 'https://database.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
  t.after(() => {
    for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
      if (restore[name] === undefined) delete process.env[name];
      else process.env[name] = restore[name];
    }
  });
}

test('restart looks up the current A/B grant and deployment receipt without reading caller credentials', async t => {
  const callerId = '2599f935-4f70-4090-9a2a-71fa42362699';
  mockDatabase(t);
  const revision = 'a'.repeat(40);
  const thumbprint = validatePublicKeyMetadata(key).thumbprint;
  const initialId = '00000000-0000-4000-8000-000000000001';
  const code = 'e-0123456789ab';
  let mode = '';
  const client = createServiceRoleClient(async input => {
    const url = new URL(String(input));
    const query = url.searchParams;
    const table = url.pathname.split('/').pop();
    if (table !== 'apps') assert.equal(query.get('environment_id'), 'eq.' + environmentId);
    if (table === 'apps') {
      assert.match(query.get('select')!, /app_links!inner\(team_id\)/);
      assert.equal(query.get('app_links.team_id'), 'eq.' + key.teamId);
    } else if (table !== 'app_api_stage_one_routes') assert.equal(query.get('team_id'), 'eq.' + key.teamId);
    switch (table) {
      case 'app_api_stage_one_routes':
        assert.equal(query.get('target_app_id'), 'eq.' + targetAppId);
        assert.equal(query.get('enabled'), 'eq.true');
        assert.equal(query.get('app_api_stage_one_route_callers.caller_app_id'), 'eq.' + callerId);
        assert.match(query.get('select')!, /app_api_stage_one_route_callers!inner/);
        return Response.json(mode === 'revoked' ? [] : [{ team_id: key.teamId }]);
      case 'apps':
        assert.equal(query.get('fc_status'), 'eq.live');
        assert.equal(query.get('deploy_token'), 'is.null');
        assert.equal(query.get('id'), 'eq.' + targetAppId);
        return Response.json({ id: targetAppId, slug: 'target', fc_region: 'cn-hangzhou', fc_endpoint: endpoint,
          ...(mode === 'modern' && query.get('select')?.includes('app_environment_migrations(') ? {
            app_environment_migrations: { app_id: targetAppId, phase: 'active', initial_environment_id: initialId,
              app_environments: { app_id: targetAppId, id: initialId, lifecycle: 'active', code } },
          } : {}),
          function_naming_mode: mode === 'modern' ? 'environment_code' : 'legacy',
          fc_function_name: mode === 'modern' ? code : 'target', deploy_attempt_id: randomUUID(), deployed_revision: revision });
      case 'app_api_signing_keys':
        assert.equal(query.get('app_id'), 'eq.' + targetAppId);
        return Response.json({ key_id: key.keyId, public_key_pem: key.publicKeyPem, revision: 1,
          deployed_attempt_id: mode === 'no receipt' ? null : deployment.attemptId,
          deployed_revision: mode === 'not ready' ? null : 1, deployed_app_revision: revision });
      case 'app_api_stage_one_deploy_receipts':
        assert.equal(query.get('app_id'), 'eq.' + targetAppId);
        assert.equal(query.get('attempt_id'), 'eq.' + deployment.attemptId);
        return Response.json({ function_name: mode === 'modern' ? code : 'target', app_revision: revision, build_revision: mode === 'stale' ? 'b'.repeat(40) : revision,
          signing_key_id: key.keyId, signing_key_revision: 1, public_key_thumbprint: mode === 'wrong key' ? 'other' : thumbprint });
      default: throw Error('unexpected query');
    }
  });
  const read = () => readDirectKongDeployment(environmentId, targetAppId, callerId, AbortSignal.timeout(1000), client);
  assert.deepEqual((await read())?.key, key);
  mode = 'modern';
  const modern = await read();
  assert.equal(modern?.key.environmentId, environmentId);
  assert.equal(modern?.target.environmentCode, code);
  mode = 'revoked';
  assert.equal(await read(), null);
  for (mode of ['wrong key', 'stale', 'not ready', 'no receipt']) await assert.rejects(read());
});

test('startup without certificates schedules non-overlapping claims and 25s refresh', async t => {
  mockDatabase(t);
  const scheduled = new Map<number, () => Promise<void>>();
  t.mock.method(globalThis, 'setInterval', (task: () => Promise<void>, delay: number) => {
    scheduled.set(delay, task);
    return { unref() { return this; } };
  });
  const calls: string[] = [];
  let release: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    calls.push(new URL(input).pathname);
    await hold;
    return Response.json([]);
  });
  const stop = startDirectKongRuntime({
    APP_API_DIRECT_KONG_ENABLED: 'true', APP_API_STAGE_ONE_ENABLED: 'true',
    APP_API_STAGE_ONE_APP_ALLOWLIST: '2599f935-4f70-4090-9a2a-71fa42362699,' + targetAppId,
    APP_API_GATEWAY_ENVIRONMENT_ID: environmentId, APP_API_DIRECT_KONG_ADMIN_ORIGIN: admin,
    APP_API_DIRECT_KONG_INVENTORY: JSON.stringify({ [targetAppId]: { upstreamOrigin: endpoint, gatewayHost: 'dev.test' } }),
  });
  assert.ok(stop);
  t.after(async()=>{release();await stop();});
  await scheduled.get(2000)!();
  await scheduled.get(25000)!();
  await new Promise(resolve => setImmediate(resolve));
  const first = ['/rest/v1/rpc/app_api_stage_one_publisher_direct_claim', '/rest/v1/app_api_stage_one_routes'];
  assert.deepEqual(calls, first);
  release!();
  await new Promise(resolve => setImmediate(resolve));
  await scheduled.get(2000)!();
  await scheduled.get(25000)!();
  assert.deepEqual(calls, [...first, ...first]);
});

test('periodic refresh stops if a second grant is pending withdrawal despite an eligible first grant', async () => {
  const { refresh, events } = setup('partial revocation pending');
  await refresh();
  assert.ok(!events.includes('upload'));
});

test('registry proof binds exact attempt, rechecks fence before upload and never falls back to legacy', async()=>{
  const {validatePublicKeyMetadata}=await import('../../src/lib/app-api/public-keys.js');
  const binding={targetAppId,teamId:key.teamId,fcEndpoint:endpoint,appRevision:'abc',functionName:'target',
    attemptId:deployment.attemptId,keyId:key.keyId,callerAppIds:[randomUUID()],appCode:'a-295gsf1ngs3g',
    thumbprint:validatePublicKeyMetadata(key).thumbprint,gatewayHost:'qa-app-api.dev.teamclu.cn'};
  const events:string[]=[];
  const deps={
    async canRefresh(){return false;},async readDeployment(){return deployment;},
    originConfig:()=>config,async verifyOrigin(){},
    async send(url: string,init:RequestInit){
      const body=JSON.parse(String(init.body));
      if(url.endsWith('signing-proof')){
        const msg=['teamclu-kong-proof-v1',environmentId,targetAppId,body.challenge].join('\n');
        return Response.json({signature:sign('sha256',Buffer.from(msg),privateKey).toString('base64url')});
      }
      events.push(body.attemptId);
      return Response.json({ok:true});
    }
  };
  const refresh=createOriginRefresh(deps,binding,async()=>{events.push('current');});
  await refresh();
  assert.deepEqual(events,[]);
  await refresh([key]);
  await assert.rejects(createOriginRefresh(deps,{...binding,attemptId:randomUUID()})([key]));
  await assert.rejects(createOriginRefresh(deps,binding,async()=>{throw Error('expired');})([key]));
  assert.deepEqual(events,['current',deployment.attemptId]);
});

test('list-free dev runtime schedules registry renewals and no readiness or refresh during shutdown', async t => {
  mockDatabase(t);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const name = new URL(input).pathname.split('/').at(-1)!;
    calls.push(name);
    if(name==='app_api_withdrawal_metrics')return Response.json({pendingCount:0,oldestPendingAt:null});
    return Response.json(name === 'app_api_default_shutdown' ? true : []);
  });
  for (const disabled of [false, true]) {
    const stop = startDirectKongRuntime({
      APP_API_DIRECT_KONG_ENABLED: 'true', APP_API_GATEWAY_ENVIRONMENT_ID: environmentId,
      APP_API_DIRECT_KONG_ADMIN_ORIGIN: admin, APP_API_STAGE_ONE_ENABLED: disabled ? 'false' : undefined,
    });
    assert.ok(stop);
    await new Promise(resolve => setImmediate(resolve));
    await stop();
    assert.deepEqual(calls.splice(0).sort(), (disabled
      ? ['app_api_default_shutdown', 'app_api_stage_one_publisher_direct_claim', 'app_api_withdrawal_metrics']
      : ['app_api_default_readiness_candidates', 'app_api_registry', 'app_api_stage_one_publisher_direct_claim', 'app_api_withdrawal_metrics']).sort());
  }
});

test('renewal uses earliest deadlines and completes two full batches within a 60s TTL', async () => {
  const { createRegistryRenewal } = await import('../../src/lib/app-api/direct-kong-runtime.js');
  let now = 0;
  const targets = Array.from({ length: 8 }, (_, i) => ({ targetAppId: String(i), attemptId: String(i) }));
  const issued = new Map<string, number>();
  const order: string[] = [];
  const renew = createRegistryRenewal(() => now);
  async function cycle(rows: typeof targets) {
    await renew(rows, async target => {
      order.push(target.targetAppId);
      if (order.length % 4 === 1) now += 12000;
      const previous = issued.get(target.targetAppId);
      if (previous !== undefined) assert.ok(now - previous < 60000);
      issued.set(target.targetAppId, now);
      return now;
    });
  }
  await cycle(targets);
  assert.equal(issued.size, 8);
  now += 7000;
  await cycle([...targets].reverse());
  assert.equal(order.length, 8);
  now += 7000;
  await cycle([...targets].reverse());
  assert.deepEqual(order.slice(8, 12).sort(), ['0','1','2','3']);
  assert.equal(order.length, 16);
});

test('server runtime requires authenticated evidence for admission and keeps withdrawal discovery independent', async t => {
  mockDatabase(t);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const name = new URL(input).pathname.split('/').at(-1)!;
    calls.push(name);
    if (name === 'app_api_withdrawal_metrics')
      return Response.json({pendingCount:1, oldestPendingAt:'2026-12-28T01:00:00Z'});
    return Response.json([]);
  });
  const env = {
    APP_API_DIRECT_KONG_ENABLED: 'true', APP_API_GATEWAY_ENVIRONMENT_ID: environmentId,
    APP_API_DIRECT_KONG_ADMIN_ORIGIN: admin, APP_API_SCOPED_KONG_ENABLED:'true',
  };
  assert.throws(() => startDirectKongRuntime(env));
  assert.throws(() => startDirectKongRuntime({...env, APP_API_SCOPED_EVIDENCE_TOKEN:'bad'}));
  assert.deepEqual(calls, []);
  const draining = startDirectKongRuntime({ ...env, APP_API_B1_ENABLED: 'false',
    APP_API_SCOPED_EVIDENCE_TOKEN: randomBytes(32).toString('base64url') });
  assert.ok(draining);
  await new Promise(resolve => setImmediate(resolve));
  await draining();
  const disabled = calls.splice(0);
  assert.ok(disabled.includes('app_api_pending_withdrawals'));
  assert.ok(disabled.includes('app_api_scoped_origin_targets'), 'admission pause retains serving origin renewal');
  for (const enabled of ['true','false']) {
    const stop = startDirectKongRuntime({...env, APP_API_SCOPED_KONG_ENABLED: enabled,
      APP_API_SCOPED_EVIDENCE_TOKEN: randomBytes(32).toString('base64url')});
    assert.ok(stop);
    await new Promise(resolve => setImmediate(resolve));
    await stop();
    assert.ok(calls.splice(0).includes('app_api_pending_withdrawals'));
  }
});

test('invalid scoped mode fails before starting any background work', t => {
  const timers: number[] = [];
  t.mock.method(globalThis,'setInterval',(_task: unknown, delay: number) => {
    timers.push(delay);
    return {unref() {return this;}};
  });
  assert.throws(() => startDirectKongRuntime({
    APP_API_DIRECT_KONG_ENABLED:'true',APP_API_GATEWAY_ENVIRONMENT_ID:environmentId,
    APP_API_DIRECT_KONG_ADMIN_ORIGIN:admin,APP_API_SCOPED_KONG_ENABLED:'typo',
  }),/Invalid scoped mode/);
  assert.deepEqual(timers,[]);
});

test('actual Cloud API entry point rejects invalid evidence configuration before listening', async () => {
  const {spawnSync} = await import('node:child_process');
  const {fileURLToPath} = await import('node:url');
  const result = spawnSync(process.execPath, ['--import','tsx',fileURLToPath(new URL('../../src/server.ts', import.meta.url))], {
    timeout: 20000, encoding:'utf8',
    env:{
      HOST:'127.0.0.1',APP_API_DIRECT_KONG_ENABLED:'true',APP_API_GATEWAY_ENVIRONMENT_ID:environmentId,
      APP_API_DIRECT_KONG_ADMIN_ORIGIN:admin,APP_API_SCOPED_KONG_ENABLED:'true',
      APP_API_SCOPED_EVIDENCE_TOKEN:'malformed-secret',
    },
  });
  assert.equal(result.status,1);
  assert.match(result.stderr,/Invalid scoped evidence configuration/);
  assert.doesNotMatch(result.stdout+result.stderr,/malformed-secret|\[fc\] listening/);
});
