import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { ServingBinding } from '../../src/lib/app-api/scoped-fc-readback.js';
import { makeFcOps } from '../../src/lib/app-platform/aliyun/fc.js';
import { setAppPlatformForTests } from '../../src/lib/app-platform/index.js';
import { originJwks, ORIGIN_VERSION_CLAIM_MAPPING, readAppsOriginAuthConfig } from '../../src/lib/apps-origin-auth.js';
import { verifyApigOriginTrigger } from '../../src/lib/provisioning/app-runtime-info.js';

afterEach(() => setAppPlatformForTests(null));

function fixture() {
  const accountId = '123456789';
  const region = 'cn-hangzhou';
  const appId = '3bfbd199-a447-4f56-888a-b5b838211225';
  const endpoint = 'https://opaque.cn-hangzhou-vpc.fcapp.run';
  const triggerId = 'trigger-1';
  const target = { appId, slug: 'demo', fcFunctionName: 'demo' };
  const env = {
    APPS_FC_ORIGIN_MODE: 'private-trigger-jwt', ALIYUN_ACCOUNT_ID: accountId, APPS_REGION: region,
    APPS_FC_ROUTE_DOMAIN: 'origin.example.test',
    APPS_FC_ORIGIN_KEYRING: JSON.stringify({ active: { version: 'v1', key: Buffer.alloc(32, 42).toString('base64url') } }),
  };
  const originAuth = readAppsOriginAuthConfig(env);
  const expectedEnv = { TEAMCLU_INTERNAL_ORIGIN_KEY: Buffer.alloc(32, 7).toString('base64url') };
  const live = {
    state: 'serving', initial: true, profile: null, appId, appEnvironmentId: 'c9c8903e-b3b0-488c-b3e7-18c8d29ad73d',
    target, region, upstreamOrigin: endpoint, triggerId,
    receipt: { functionId: 'fn-1', deployMarker: 'a'.repeat(32), artifactKind: 'fc-zip-checksum', artifactIdentity: '123' },
  } as ServingBinding;
  const fn = {
    functionName: 'demo', functionArn: 'acs:fc:' + region + ':' + accountId + ':functions/demo', functionId: 'fn-1',
    codeChecksum: '123', environmentVariables: { ...expectedEnv, TEAMCLU_DEPLOY_MARKER: 'a'.repeat(32) },
  };
  const config: any = {
    authType: 'jwt', disableURLInternet: true, methods: ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH'],
    authConfig: { JWKS: originJwks(originAuth, appId), TokenLookup: 'header:X-Teamclu-Origin-Authorization:Bearer ',
      ClaimPassBy: ORIGIN_VERSION_CLAIM_MAPPING },
  };
  const trigger = { triggerId, triggerName: 'http', triggerType: 'http', targetArn: fn.functionArn, qualifier: 'LATEST',
    status: 'Enabled', httpTrigger: { urlIntranet: endpoint } };
  const triggers = [{ ...trigger }];
  const domains: unknown[] = [];
  const writes: string[] = [];
  const getTrigger = async () => ({ body: { ...trigger, triggerConfig: JSON.stringify(config) } });
  const listTriggers = async () => ({ body: { triggers } });
  const listCustomDomains = async () => ({ body: { customDomains: domains } });
  const updateTrigger = async (_name: string, _trigger: string, request: any) => {
    writes.push(request.body.triggerConfig);
    Object.assign(config, JSON.parse(request.body.triggerConfig));
  };
  const client = {
    getTrigger, listTriggers, listCustomDomains, updateTrigger,
    getTriggerWithOptions: getTrigger, listTriggersWithOptions: listTriggers, listCustomDomainsWithOptions: listCustomDomains,
    updateTriggerWithOptions: updateTrigger,
    createTrigger: async () => { throw { code: 'TriggerAlreadyExists' }; },
  };
  const ops = makeFcOps(client, { bucket: 'fixture', role: undefined, region, originAuth });
  setAppPlatformForTests(() => ({ platform: { region, compute: { ops: () => ops, getFunction: async () => fn } } } as any));
  const verify = (preflight?: () => Promise<void>, current = async () => true) =>
    verifyApigOriginTrigger(live, accountId, expectedEnv, AbortSignal.timeout(1000), preflight, env, current);
  return { verify, config, trigger, triggers, fn, domains, writes, live, ops, target, endpoint, triggerId, client, env, originAuth };
}

test('read-only until preflight passes, then update only WhiteList and verify fresh readback', async () => {
  const { verify, config, writes, endpoint, triggerId } = fixture();
  const original = structuredClone(config);
  assert.deepEqual(await verify(), { endpoint, triggerId, exempt: false });
  await assert.rejects(verify(async () => { throw Error('preflight'); }));
  assert.deepEqual(writes, []);
  assert.deepEqual(await verify(async () => {}), { endpoint, triggerId, exempt: true });
  original.authConfig.WhiteList = ['/internal/api/*'];
  assert.deepEqual(JSON.parse(writes[0]), original);
  assert.equal((await verify(async () => { throw Error('unexpected second preflight'); })).exempt, true);
  assert.equal(writes.length, 1);
});

test('reject changed deployment or trigger during preflight before any write', async () => {
  for (const drift of [
    (f: ReturnType<typeof fixture>) => { f.fn.codeChecksum = '321'; },
    (f: ReturnType<typeof fixture>) => { f.trigger.triggerId = 'new'; },
    (f: ReturnType<typeof fixture>) => { f.config.authConfig.TokenLookup = 'bad'; },
  ]) {
    const f = fixture();
    await assert.rejects(f.verify(async () => { drift(f); }));
    assert.equal(f.writes.length, 0);
  }
});

test('refuse drift before reaching either health check or write', async () => {
  const cases: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.fn.functionArn += '/old'; }, f => { f.fn.functionId = 'other'; },
    f => { f.fn.environmentVariables.TEAMCLU_INTERNAL_ORIGIN_KEY = 'other'; },
    f => { f.fn.environmentVariables.TEAMCLU_DEPLOY_MARKER = 'b'.repeat(32); },
    f => { f.env.ALIYUN_ACCOUNT_ID = '123'; }, f => { f.live.initial = false; },
    f => { f.trigger.qualifier = 'stable'; }, f => { f.trigger.status = 'Disabled'; },
    f => { f.triggers.length = 0; }, f => { f.triggers.push({ ...f.trigger }); },
    f => { f.trigger.targetArn += '-sibling'; }, f => { f.trigger.httpTrigger.urlIntranet = 'http://opaque.cn-hangzhou-vpc.fcapp.run'; },
    f => { f.live.upstreamOrigin = 'https://sibling.cn-hangzhou-vpc.fcapp.run'; },
    f => { f.domains.push({ domainName: 'other', routeConfig: { routes: [{ functionName: 'demo' }] } }); },
    f => { f.config.disableURLInternet = false; }, f => { f.config.methods.pop(); },
    f => { f.config.authConfig.JWKS.keys[0].alg = 'RS256'; }, f => { f.config.authConfig.ClaimPassBy = ''; },
    f => { f.config.authConfig.WhiteList = ['/internal/api/*', '/*']; }, f => { f.config.authConfig.whiteList = ['/*']; },
  ];
  for (const drift of cases) {
    const f = fixture();
    drift(f);
    let checked = false;
    await assert.rejects(f.verify(async () => { checked = true; }), String(drift));
    assert.equal(checked, false, String(drift));
    assert.equal(f.writes.length, 0);
  }
});

test('do not attest unconfirmed writes or surface SDK credentials', async () => {
  const f = fixture();
  f.client.updateTriggerWithOptions = async () => {};
  await assert.rejects(f.verify(async () => {}));
  f.client.updateTriggerWithOptions = async () => { throw Error('sensitive-jwks'); };
  await assert.rejects(f.verify(async () => {}), error => !String(error).includes('sensitive-jwks'));
});

test('redeploy preserves exact exemption and rejects an unexpected exemption', async () => {
  const { ops, config, writes, target, endpoint } = fixture();
  config.authConfig.WhiteList = ['/internal/api/*'];
  assert.equal(await ops.ensurePrivateOrigin('demo', target, undefined, true), endpoint);
  assert.deepEqual(config.authConfig.WhiteList, ['/internal/api/*']);
  config.authConfig.WhiteList = ['/*'];
  const count = writes.length;
  await assert.rejects(ops.ensurePrivateOrigin('demo', target, undefined, true));
  assert.equal(writes.length, count);
});

test('a secondary environment needs its own function identity and derived JWT key', async () => {
  const f = fixture();
  const name = 'e-0123456789ab';
  f.live.initial = false;
  Object.assign(f.target, { fcFunctionName: name, functionNamingMode: 'environment_code', environmentCode: name,
    originEnvironmentId: f.live.appEnvironmentId });
  f.fn.functionName = name;
  f.trigger.targetArn = f.fn.functionArn = f.fn.functionArn.replace('/demo', '/' + name);
  f.triggers[0].targetArn = f.fn.functionArn;
  await assert.rejects(f.verify(async () => {}));
  assert.equal(f.writes.length, 0);
  f.config.authConfig.JWKS = originJwks(f.originAuth, f.live.appId, f.live.appEnvironmentId);
  assert.equal((await f.verify()).exempt, false);
});

test('reject a readback where the exemption landed but the provider changed JWT verification', async () => {
  const f = fixture();
  const write = f.client.updateTriggerWithOptions;
  f.client.updateTriggerWithOptions = async (...args) => {
    await write(...args);
    f.config.authConfig.TokenLookup = 'header:other:Bearer ';
  };
  await assert.rejects(f.verify(async () => {}));
  assert.equal(f.writes.length, 1);
});

test('a superseded lease after the last FC read prevents the write', async () => {
  const f = fixture();
  await assert.rejects(f.verify(async () => {}, async () => false));
  assert.equal(f.writes.length, 0);
});

test('unenrolled redeploy restores JWT-only even if the provider had an exact exemption', async () => {
  const { ops, config, target, endpoint } = fixture();
  config.authConfig.WhiteList = ['/internal/api/*'];
  assert.equal(await ops.ensurePrivateOrigin('demo', target), endpoint);
  assert.equal(config.authConfig.WhiteList, undefined);
});

test('enrolled redeploy rotates JWT keys and verifies the exact existing exemption survived', async () => {
  const { ops, config, target, endpoint, originAuth, client } = fixture();
  config.authConfig.WhiteList = ['/internal/api/*'];
  const rotated = { ...originAuth, previousKey: originAuth.activeKey,
    activeKey: { version: 'v2', masterKey: Buffer.alloc(32, 19) } };
  Object.assign(originAuth, rotated);
  assert.equal(await ops.ensurePrivateOrigin('demo', target, undefined, true), endpoint);
  assert.deepEqual(config.authConfig.JWKS, originJwks(rotated, target.appId));
  assert.deepEqual(config.authConfig.WhiteList, ['/internal/api/*']);
  const update = client.updateTrigger;
  client.updateTrigger = async (...args) => {
    await update(...args);
    delete config.authConfig.WhiteList;
  };
  await assert.rejects(ops.ensurePrivateOrigin('demo', target, undefined, true));
});

test('first enrolled deployment cannot add the exemption', async () => {
  const { ops, config, target } = fixture();
  await ops.ensurePrivateOrigin('demo', target, undefined, true);
  assert.equal(config.authConfig.WhiteList, undefined);
});
