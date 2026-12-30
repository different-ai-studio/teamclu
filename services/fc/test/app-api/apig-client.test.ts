import { fixture as fakeGateway } from './apig-fixture.js';
import OpenApi from '@alicloud/openapi-client';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApigClient, type ApigCall, type ApigGrant } from '../../src/lib/app-api/apig-client.js';

const gatewayEnvironmentId = '00000000-0000-0000-0000-000000000001';
const targetAppEnvironmentId = '00000000-0000-0000-0000-000000000002';
const host = targetAppEnvironmentId + '.internal.example';
const config = { gatewayEnvironmentId, instanceId: 'gw', httpApiId: 'api', environmentId: 'env',
  accountId: '123', region: 'cn-hangzhou', domainIds: { [host]: 'dom' } };
const path = '/internal/api/v1/check';
const routeKey = [gatewayEnvironmentId, targetAppEnvironmentId, 'GET', path].join(':');
const input = {
  gatewayEnvironmentId, instanceId: 'gw', callerAppEnvironmentId: '00000000-0000-0000-0000-000000000003',
  consumerId: null, serviceId: null, routeId: null, ruleId: null, routeKey, current: async () => true,
  route: { gatewayEnvironmentId, targetAppEnvironmentId, method: 'GET', path, host, routeKey,
    backend: { region: config.region, accountId: '123', functionName: 'provider', qualifier: '4', serviceTls: 'SIMPLE' } },
  apiKey: 'x'.repeat(43),
} satisfies ApigGrant;
const ids = { consumerId: 'cs', serviceId: 'svc', routeId: 'rt', ruleId: 'rule' };

function fixture() {
  const gateway = fakeGateway(host, input.apiKey);
  return { ...gateway, client: createApigClient(config, gateway.call) };
}

test('read back all pages and policies before deploy, then grant only once despite a lost reply', async () => {
  const { client, writes, rows, settings } = fixture();
  settings.timeout = 'CreateConsumerAuthorizationRules';
  assert.deepEqual(await client.grant(input), ids);
  const writesBefore = writes.slice();
  assert.equal(writes.filter(a => a === 'CreateAndAttachPolicy').length, 3);
  assert.ok(writes.lastIndexOf('CreateAndAttachPolicy') < writes.indexOf('DeployHttpApi'));
  assert.ok(writes.indexOf('DeployHttpApi') < writes.indexOf('CreateConsumerAuthorizationRules'));
  const policies = Object.fromEntries(rows.ListPolicies.map(p => [p.className, JSON.parse(p.config)]));
  assert.deepEqual(policies.Authentication, { authenticationType: 'Apikey', enable: true });
  assert.deepEqual(policies.ServiceTls, { mode: 'SIMPLE', enable: true });
  assert.deepEqual(policies.HeaderModify.headerOpItems, [{ directionType: 'Request', opType: 'Remove',
    key: 'X-Api-Key', value: '', policyValueGenerateMode: 'Custom' }]);
  assert.deepEqual(await client.grant(input), ids);
  assert.deepEqual(await client.grant({ ...input, ...ids }), ids);
  assert.deepEqual(writes, writesBefore);
});

test('recover by full owner metadata, never adopt same-name foreign objects or mismatched registered ids', async () => {
  const { client, rows, settings } = fixture();
  settings.timeout = 'CreateConsumer';
  await client.grant(input);
  await assert.rejects(client.grant({ ...input, routeId: 'other' }), /conflict/);
  rows.ListConsumers[0].description = 'foreign';
  await assert.rejects(client.grant(input), /conflict/);
  await assert.rejects(client.revoke(input), /conflict/);
});

test('lost grant IDs can be revoked repeatedly without changing sibling rules or authentication', async () => {
  const { client, rows, writes } = fixture();
  await client.grant(input);
  const sibling = { ...rows.QueryConsumerAuthorizationRules[0], consumerId: 'other', consumerAuthorizationRuleId: 'second' };
  rows.QueryConsumerAuthorizationRules.push(sibling);
  await client.revoke(input);
  await client.revoke(input);
  assert.deepEqual(rows.QueryConsumerAuthorizationRules, [sibling]);
  assert.equal(writes.filter(a => a.startsWith('Remove')).length, 1);
  assert.equal(rows.ListPolicies.length, 3);
});

for (const field of ['case', 'method', 'domain', 'version', 'backend', 'auth', 'tls', 'header', 'attachment']) {
  test('reject drift before deploy or grant: ' + field, async () => {
    const { client, rows, writes, settings } = fixture();
    settings.mutate = () => {
      const r = rows.ListHttpApiRoutes[0];
      if (r && field === 'case') r.match.ignoreUriCase = true;
      if (r && field === 'method') r.match.methods.push('POST');
      if (r && field === 'domain') r.domainInfos[0].name = 'other.example';
      if (r && field === 'backend') r.backend.services[0].serviceId = 'other';
      if (field === 'version' && rows.ListServices.length) rows.ListServices[0].qualifier = '5';
      for (const p of rows.ListPolicies) {
        if (field === 'attachment') p.attachments[0].gatewayId = 'other';
        if (p.className === ({ auth: 'Authentication', tls: 'ServiceTls', header: 'HeaderModify' } as any)[field])
          p.config = '{"enable":false}';
      }
    };
    await assert.rejects(client.grant(input));
    assert.ok(!writes.includes('DeployHttpApi') && !writes.includes('CreateConsumerAuthorizationRules'));
  });
}

test('retry throttles only within bounds, sanitize access denied, fence stale leases', async () => {
  const { client, writes, settings } = fixture();
  settings.throttle = 10;
  await assert.rejects(client.grant(input), /retry/);
  assert.equal(settings.throttle, 7);
  settings.throttle = 1;
  settings.deny = 'ListServices';
  await assert.rejects(client.grant(input), e => /denied/.test(String(e)) && !JSON.stringify(e).includes(input.apiKey));
  settings.deny = '';
  const n = writes.length;
  await assert.rejects(client.grant({ ...input, current: async () => false }), /stale/);
  await assert.rejects(client.grant({ ...input, instanceId: 'other' }), /conflict/);
  assert.equal(writes.length, n);
});

test('SDK refuses broken Apps profile and never reuses unrelated default credentials', () => {
  const previous = process.env;
  try {
    process.env = { APPS_ACCESS_KEY_ID: 'incomplete', ACCESS_KEY_ID: 'default', ACCESS_KEY_SECRET: 'default' };
    assert.throws(() => createApigClient(config), /denied/);
  } finally { process.env = previous; }
});

test('real ROA adapter unwraps body.data and disables opaque SDK retries', async t => {
  const calls: any[] = [];
  t.mock.method(OpenApi.default.prototype, 'callApi', async function (this: any, params, request, runtime) {
    calls.push({ params, request, runtime, endpoint: this._endpoint });
    return { body: { code: 'Ok', data: { totalSize: 0, items: [] } } };
  });
  const previous = process.env;
  try {
    process.env = { APPS_ACCESS_KEY_ID: 'dummy', APPS_ACCESS_KEY_SECRET: 'dummy', APPS_OSS_BUCKET: 'dummy',
      APPS_REGION: 'cn-hangzhou', ALIYUN_ACCOUNT_ID: '123' };
    await createApigClient(config).revoke(input);
  } finally { process.env = previous; }
  assert.deepEqual(calls.map(c => c.params.pathname), ['/v1/consumers', '/v1/http-apis/api/routes']);
  assert.equal(calls[0].params.version, '2024-03-27');
  assert.equal(calls[0].params.style, 'ROA');
  assert.equal(calls[0].params.protocol, 'HTTPS');
  assert.equal(calls[0].endpoint, 'apig.cn-hangzhou.aliyuncs.com');
  assert.equal(calls[0].runtime.autoretry, false);
});

test('registered service must be corroborated by target-specific TLS policy for unpinned recovery', async () => {
  const { client, rows } = fixture();
  await client.grant(input);
  const other = '00000000-0000-0000-0000-000000000009';
  const otherHost = other + '.internal.example';
  const otherKey = [gatewayEnvironmentId, other, 'GET', path].join(':');
  const otherInput = { ...input, routeKey: otherKey, route: { ...input.route, routeKey: otherKey,
    host: otherHost, targetAppEnvironmentId: other } };
  config.domainIds[otherHost] = 'dom2';
  try {
    const call: ApigCall = async ({ action }) => {
      if (!['ListServices', 'ListPolicies'].includes(action)) throw { statusCode: 403 };
      return { data: { items: rows[action], totalSize: rows[action].length } };
    };
    await assert.rejects(createApigClient(config, call).grant(otherInput), /conflict/);
  } finally { delete config.domainIds[otherHost]; }
});

test('duplicate create replies require exact policy readback', async () => {
  const { client, settings, writes } = fixture();
  settings.duplicate = 'CreateAndAttachPolicy';
  assert.deepEqual(await client.grant(input), ids);
  assert.equal(writes.filter(v => v === 'CreateAndAttachPolicy').length, 3);
});

test('an uncertain delete with the old rule still present cannot ACK', async () => {
  const { client, call } = fixture();
  await client.grant(input);
  let deletes = 0;
  const uncertain = createApigClient(config, async req => {
    if (req.method === 'DELETE') { deletes++; throw { code: 'ETIMEDOUT' }; }
    return call(req);
  });
  await assert.rejects(uncertain.revoke(input), /unconfirmed/);
  assert.equal(deletes, 1);
});

test('contradictory effective route auth or alternate deployed backend never allows a rule', async () => {
  for (const drift of [{ enableAuth: false }, { authConfig: { authMode: 'NoAuth' } },
    { authConfig: { authType: 'Jwt' } }, { match: { headers: [{ name: 'Authorization' }] } }]) {
    const { client, settings, rows, writes } = fixture();
    settings.mutate = () => {
      const route = rows.ListHttpApiRoutes[0];
      if (route?.deployStatus === 'Deployed') Object.assign(route, drift);
    };
    await assert.rejects(client.grant(input), /conflict/);
    assert.ok(!writes.includes('CreateConsumerAuthorizationRules'));
  }
});

test('a lost service response is not proof of ownership and must not attach any policy', async () => {
  const { client, settings, writes } = fixture();
  settings.timeout = 'CreateService';
  await assert.rejects(client.grant(input), /conflict|unconfirmed/);
  assert.deepEqual(writes, ['CreateService']);
});

test('an RRSA role for a different account cannot override the pinned FC account', () => {
  const previous = process.env;
  try {
    process.env = { APPS_ALIYUN_CREDENTIAL_MODE: 'rrsa', ALIBABA_CLOUD_ROLE_ARN: 'acs:ram::456:role/test',
      ALIBABA_CLOUD_OIDC_PROVIDER_ARN: 'acs:ram::456:oidc-provider/test', ALIBABA_CLOUD_OIDC_TOKEN_FILE: '/dev/null',
      APPS_OSS_BUCKET: 'dummy', APPS_REGION: config.region, ALIYUN_ACCOUNT_ID: '123' };
    assert.throws(() => createApigClient(config), /denied/);
  } finally { process.env = previous; }
});

for (const failure of ['timeout-name', 'empty-body', 'invalid-body', 'parse-error']) {
  test('read back instead of replaying an uncertain write after ' + failure, async () => {
    const { call, writes } = fixture();
    const client = createApigClient(config, async req => {
      const response = await call(req);
      if (req.action !== 'CreateConsumerAuthorizationRules') return response;
      if (failure === 'timeout-name') throw { name: 'RequestTimeoutError' };
      if (failure === 'parse-error') throw new SyntaxError('truncated response');
      return failure === 'empty-body' ? undefined : 'invalid JSON';
    });
    assert.deepEqual(await client.grant(input), ids);
    assert.equal(writes.filter(a => a === 'CreateConsumerAuthorizationRules').length, 1);
  });
}

for (const drift of [{ enableAuth: false }, { authConfig: { authMode: 'NoAuth' } }]) {
  test('explicit anonymous draft must not deploy ' + JSON.stringify(drift), async () => {
    const { client, settings, rows, writes } = fixture();
    settings.mutate = () => {
      const r = rows.ListHttpApiRoutes[0];
      if (r?.deployStatus === 'NotDeployed') Object.assign(r, drift);
    };
    await assert.rejects(client.grant(input), /conflict/);
    assert.ok(!writes.includes('DeployHttpApi'));
  });
}

for (const drift of [{ enableAuth: false }, { authConfig: { authMode: 'NoAuth' } },
  { deployStatus: 'DeployedWithChanges' }, { deployStatus: 'UndeployFailed' }, { deployStatus: 'unknown' }]) {
  test('after deletion refuse withdrawal ACK for ambiguous or anonymous route ' + JSON.stringify(drift), async () => {
    const { client, settings, rows } = fixture();
    await client.grant(input);
    settings.mutate = () => {
      rows.ListHttpApiRoutes[0] = { ...rows.ListHttpApiRoutes[0], ...drift };
    };
    await assert.rejects(client.revoke(input), /conflict|unconfirmed/);
    assert.deepEqual(rows.QueryConsumerAuthorizationRules, []);
    await assert.rejects(client.revoke(input), /conflict|unconfirmed/);
  });
}

function version(qualifier: string, pinned: Partial<ApigGrant> = {}): ApigGrant {
  return { ...input, previousQualifier:pinned.serviceId ? (qualifier==='1'?'2':'1') : null, ...pinned, route: { ...input.route, backend: { ...input.route.backend, qualifier } } };
}

test('switching 1 → 2 → 1 keeps the shared route and both caller rules, including a lost update response', async () => {
  const {client, rows, writes, settings} = fixture();
  const first = await client.grant(version('1'));
  const peer = {callerAppEnvironmentId:'00000000-0000-0000-0000-000000000007',apiKey:'z'.repeat(43)};
  const second = await client.grant(version('1', peer));
  const rules = structuredClone(rows.QueryConsumerAuthorizationRules);
  assert.equal(rules.length, 2);
  settings.timeout = 'UpdateHttpApiRoute';
  const upgraded = await client.grant(version('2', first));
  assert.notEqual(upgraded.serviceId, first.serviceId);
  assert.equal(rows.ListHttpApiRoutes[0].backend.services[0].serviceId, upgraded.serviceId);
  assert.equal(rows.ListServices.find(s => s.serviceId === upgraded.serviceId).qualifier, '2');
  assert.deepEqual(await client.grant(version('2', {...second,...peer})), {...second,serviceId:upgraded.serviceId});
  assert.deepEqual(await client.grant(version('1', upgraded)), first);
  assert.equal(rows.ListHttpApiRoutes[0].backend.services[0].serviceId, first.serviceId);
  assert.deepEqual(rows.QueryConsumerAuthorizationRules, rules);
  assert.equal(writes.filter(a => a === 'UpdateHttpApiRoute').length, 2);
  assert.equal(writes.filter(a => a === 'DeployHttpApi').length, 3);
  assert.equal(writes.filter(a => a === 'CreateService').length, 2);
});

test('version switch rejects stale ownership or drift and resumes a verified draft without rewriting it', async () => {
  const {client, rows, writes, settings} = fixture();
  const first = await client.grant(version('1'));
  const route = rows.ListHttpApiRoutes[0];
  await assert.rejects(client.grant(version('2', {...first,serviceId:'foreign'})));
  const old = route.backend.services[0];
  old.serviceId = 'other';
  await assert.rejects(client.grant(version('2',first)));
  old.serviceId = first.serviceId;
  assert.ok(!writes.includes('UpdateHttpApiRoute'));
  settings.deny='DeployHttpApi';
  await assert.rejects(client.grant(version('2', first)), /denied/);
  assert.equal(route.deployStatus,'DeployedWithChanges');
  settings.deny='';
  await client.grant(version('2', first));
  assert.equal(route.deployStatus,'Deployed');
  assert.equal(writes.filter(a=>a==='UpdateHttpApiRoute').length,1);
});

test('a route must match the recorded service and qualifier before a switch', async () => {
  const {client, writes} = fixture();
  const first = await client.grant(version('1'));
  const n = writes.length;
  for (const previousQualifier of [null, '9', 'LATEST']) {
    await assert.rejects(client.grant(version('2',{...first,previousQualifier})));
  }
  assert.equal(writes.length,n);
});

test('version switch cannot acknowledge a deployment that still serves the previous backend', async () => {
  const {client, rows, writes, settings} = fixture();
  const first = await client.grant(version('1'));
  settings.mutate = () => {
    if (writes.at(-1) === 'DeployHttpApi') rows.ListHttpApiRoutes[0].backend.services[0].serviceId = first.serviceId;
  };
  await assert.rejects(client.grant(version('2', first)), /conflict/);
  assert.equal(writes.filter(a => a === 'CreateConsumerAuthorizationRules').length,1);
});

for (const interrupted of ['DeployedWithChanges', 'DeployFailed', 'Deployed']) {
  test('rollback from unacknowledged version 2 after ' + interrupted + ' survives interrupted rollback', async () => {
    const {client, rows, writes, settings} = fixture();
    const first = await client.grant(version('1'));
    const route = rows.ListHttpApiRoutes[0];
    if (interrupted === 'Deployed') {
      await client.grant(version('2', first)); // remote success, database ACK lost
    } else {
      settings.deny = 'DeployHttpApi';
      await assert.rejects(client.grant(version('2', first)), /denied/);
      route.deployStatus = interrupted;
    }
    const rollback = version('1', {...first, previousQualifier: '1', previousPendingQualifiers: ['2']});
    settings.deny = 'DeployHttpApi';
    await assert.rejects(client.grant(rollback), /denied/);
    assert.equal(route.backend.services[0].serviceId, first.serviceId);
    settings.deny = '';
    assert.deepEqual(await client.grant(rollback), first);
    assert.equal(route.deployStatus, 'Deployed');
    assert.equal(writes.filter(a => a === 'UpdateHttpApiRoute').length, 2);
  });
}

test('rollback rejects untrusted pending version, service, owner, TLS, and route without mutation', async () => {
  for (const drift of ['absent','third','alias','id','name','duplicate','policy','tls','route','confirmed','lost-tls']) {
    const {client, rows, writes} = fixture();
    const first = await client.grant(version('1'));
    const second = await client.grant(version('2', first));
    const rollback = version('1', {...first, previousQualifier: '1', previousPendingQualifiers: ['2']});
    const service = rows.ListServices.find(s => s.serviceId === second.serviceId);
    const policy = rows.ListPolicies.find(p => p.attachments[0].attachResourceId === second.serviceId);
    if (drift === 'absent') rollback.previousPendingQualifiers = [];
    if (drift === 'third') rollback.previousPendingQualifiers = ['3'];
    if (drift === 'alias') { service.qualifier = 'LATEST'; rollback.previousPendingQualifiers = ['LATEST']; }
    if (drift === 'id') service.serviceId = 'foreign';
    if (drift === 'name') service.name = 'foreign';
    if (drift === 'duplicate') rows.ListServices.push({...service,serviceId:'foreign'});
    if (drift === 'policy') policy.name = 'foreign';
    if (drift === 'tls') policy.config = '{"enable":false}';
    if (drift === 'route') rows.ListHttpApiRoutes[0].description = 'foreign';
    if (drift === 'confirmed') rollback.previousQualifier = null;
    if (drift === 'lost-tls') rows.ListPolicies = rows.ListPolicies.filter(p =>
      p.attachments[0].attachResourceId !== first.serviceId);
    const count = writes.length;
    await assert.rejects(client.grant(rollback), drift);
    assert.equal(writes.length, count, drift);
  }
});

test('a later lease that never created version 3 cannot strand version 2 during rollback and retry', async () => {
  const {client, rows, writes, settings} = fixture();
  const first = await client.grant(version('1'));
  const second = await client.grant(version('2', first));
  const route = rows.ListHttpApiRoutes[0];
  assert.equal(route.backend.services[0].serviceId, second.serviceId);
  const rollback = version('1', {...first, previousQualifier:'1', previousPendingQualifiers:['3','2']});
  settings.deny = 'DeployHttpApi';
  await assert.rejects(client.grant(rollback), /denied/);
  assert.equal(route.backend.services[0].serviceId, first.serviceId);
  settings.deny = '';
  assert.deepEqual(await client.grant(rollback), first);
  assert.equal(route.deployStatus, 'Deployed');
  assert.deepEqual(rows.ListServices.map(s => s.qualifier), ['1','2']);
  assert.equal(writes.filter(a => a === 'UpdateHttpApiRoute').length, 2);
});

test('an interrupted Service 3 without TLS cannot block rollback from 2 or serve as sole draft evidence', async () => {
  const {client, rows, writes, settings} = fixture();
  const first = await client.grant(version('1'));
  const second = await client.grant(version('2', first));
  settings.deny = 'CreateAndAttachPolicy';
  await assert.rejects(client.grant(version('3', {...first, previousPendingQualifiers:['2']})), /denied/);
  assert.deepEqual(rows.ListServices.map(s => s.qualifier), ['1','2','3']);
  rows.ListServices.reverse();
  const route = rows.ListHttpApiRoutes[0];
  assert.equal(route.backend.services[0].serviceId, second.serviceId);
  const rollback = version('1', {...first, previousQualifier:'1', previousPendingQualifiers:['3','2']});
  const count = writes.length;
  settings.deny = 'DeployHttpApi';
  await assert.rejects(client.grant(rollback), /denied/);
  assert.equal(route.backend.services[0].serviceId, first.serviceId);
  settings.deny = '';
  for (const previousPendingQualifiers of [[], ['3']]) {
    await assert.rejects(client.grant({...rollback, previousPendingQualifiers}), /conflict/);
  }
  assert.deepEqual(await client.grant(rollback), first);
  assert.equal(route.deployStatus, 'Deployed');
  assert.deepEqual(writes.slice(count), ['UpdateHttpApiRoute', 'DeployHttpApi']);
});

const privateHost = 'provider-abc.cn-hangzhou-vpc.fcapp.run';
const firstKey = Buffer.alloc(32, 1).toString('base64url');
const nextKey = Buffer.alloc(32, 2).toString('base64url');
function dnsGrant(originHost = privateHost, target = targetAppEnvironmentId, key = firstKey): ApigGrant {
  const routeKey = [gatewayEnvironmentId, target, 'GET', path].join(':');
  return { ...input, dns: true, routeKey, resolveOriginKey: async () => key,
    route: { ...input.route, routeKey, targetAppEnvironmentId: target, host: originHost,
      backend: { sourceType: 'DNS', originHost, serviceTls: 'SIMPLE', region: config.region,
        accountId: config.accountId, functionName: 'provider' } } };
}

function dnsFixture() {
  const other = 'peer.cn-hangzhou-vpc.fcapp.run';
  const gateway = fakeGateway(privateHost, input.apiKey, { dom2: other });
  const cfg = { ...config, domainIds: { ...config.domainIds, '00000000-0000-0000-0000-000000000005.internal.example': 'dom2' },
    originDomainIds: { [privateHost]: 'dom', [other]: 'dom2' } };
  return { ...gateway, cfg, other, client: createApigClient(cfg, gateway.call) };
}

test('private DNS deploys exact HTTPS/SNI and replaces origin headers before granting a rule', async () => {
  const {client, rows, writes} = dnsFixture();
  const result = await client.grant(dnsGrant());
  assert.deepEqual(result, ids);
  assert.equal(rows.ListServices[0].sourceType, 'DNS');
  assert.deepEqual(rows.ListServices[0].addresses, [privateHost + ':443']);
  assert.deepEqual(rows.ListHttpApiRoutes[0].backend.services, [
    {serviceId:'svc',sourceType:'DNS',protocol:'HTTPS',port:443,weight:100}]);
  const policies = Object.fromEntries(rows.ListPolicies.map(p => [p.className, JSON.parse(p.config)]));
  assert.deepEqual(policies.ServiceTls, { mode: 'SIMPLE', enable: true, sni: privateHost });
  assert.deepEqual(policies.HeaderModify, {enable:true, headerOpItems:[
    {directionType:'Request',opType:'Remove',key:'X-Api-Key',value:'',policyValueGenerateMode:'Custom'},
    {directionType:'Request',opType:'Update',key:'X-TeamClu-Origin-Key',value:firstKey,policyValueGenerateMode:'Custom'},
  ]});
  assert.ok(writes.lastIndexOf('CreateAndAttachPolicy') < writes.indexOf('DeployHttpApi'));
  assert.ok(writes.indexOf('DeployHttpApi') < writes.indexOf('CreateConsumer'));
  // Apply the configured operations to a case-insensitive HTTP header bag.
  // This checks the contract locally, not the gateway's wire implementation.
  const forwarded = new Headers([
    ['Authorization', 'Bearer business'], ['X-API-KEY',input.apiKey],
    ['X-TEAMCLU-ORIGIN-KEY', 'wrong'], ['x-teamclu-origin-key', 'second'],
  ]);
  for (const op of policies.HeaderModify.headerOpItems) {
    if (op.opType === 'Remove') forwarded.delete(op.key);
    if (op.opType === 'Update') forwarded.set(op.key, op.value);
  }
  assert.equal(forwarded.get('x-teamclu-origin-key'), firstKey);
  assert.equal(forwarded.get('x-api-key'), null);
  assert.equal(forwarded.get('authorization'), 'Bearer business');
  const before = writes.slice();
  assert.deepEqual(await client.grant({...dnsGrant(), ...result}), result);
  assert.deepEqual(writes, before);
});

test('DNS same method/path has separate destinations and selective withdrawal never needs the key', async () => {
  const {client, rows, other, writes} = dnsFixture();
  const first = await client.grant(dnsGrant());
  const second = await client.grant(dnsGrant(other, '00000000-0000-0000-0000-000000000005', nextKey));
  assert.notEqual(first.routeId, second.routeId);
  assert.notEqual(first.serviceId, second.serviceId);
  const before = writes.length;
  await client.revoke({...input, ...first, dns:true});
  await client.revoke({...input, ...first, dns:true});
  assert.deepEqual(writes.slice(before), ['RemoveConsumerAuthorizationRule']);
  assert.deepEqual(rows.QueryConsumerAuthorizationRules.map(r=>r.resourceId), [second.routeId]);
});

test('DNS reset rereads an uncertain policy update without rewriting rules', async () => {
  const {client, rows, settings, writes} = dnsFixture();
  const first = await client.grant(dnsGrant());
  const reset = {...dnsGrant(privateHost,targetAppEnvironmentId,nextKey), ...first};
  settings.timeout = 'UpdatePolicy';
  const before = writes.length;
  await client.grant(reset);
  await client.grant(reset);
  assert.deepEqual(writes.slice(before), ['UpdatePolicy']);
  assert.equal(JSON.parse(rows.ListPolicies.find(p=>p.className==='HeaderModify').config).headerOpItems[1].value,nextKey);
});

test('DNS never accepts an old key after lost update or exposes the attempted key', async () => {
  const {client, cfg, call} = dnsFixture();
  const first = await client.grant(dnsGrant());
  const uncertain = createApigClient(cfg, async req => {
    if (req.action === 'UpdatePolicy') throw {code:'ETIMEDOUT',message:nextKey};
    return call(req);
  });
  await assert.rejects(uncertain.grant({...dnsGrant(privateHost,targetAppEnvironmentId,nextKey), ...first}),
    /^Error: apig_(conflict|unconfirmed)$/);
  await assert.rejects(client.grant({...dnsGrant(), resolveOriginKey:async () => { throw Error(firstKey); }}),
    /^Error: apig_(conflict|unconfirmed|denied)$/);
});

for (const field of ['address','sni','header','attachment','owner','name']) {
  test('DNS must not repair unrelated drift during key reset: '+field, async () => {
    const {client, rows, writes} = dnsFixture();
    const first = await client.grant(dnsGrant());
    const header = rows.ListPolicies.find(p=>p.className==='HeaderModify');
    if (field==='address') rows.ListServices[0].addresses.push('other:443');
    if (field==='name') rows.ListServices[0].name = 'foreign';
    if (field==='sni') rows.ListPolicies[0].config = JSON.stringify({mode:'SIMPLE',enable:true,sni:'other'});
    if (field==='header') header.config = header.config.replace('X-Api-Key','Authorization');
    if (field==='attachment') header.attachments[0].environmentId='foreign';
    if (field==='owner') header.name='foreign';
    const before = writes.length;
    await assert.rejects(client.grant({...dnsGrant(privateHost,targetAppEnvironmentId,nextKey), ...first}),/conflict/);
    assert.equal(writes.length,before);
  });
}

test('DNS refuses an uncorroborated same-name service after a lost response', async () => {
  const {client, settings, writes} = dnsFixture();
  settings.timeout = 'CreateService';
  await assert.rejects(client.grant(dnsGrant()));
  await assert.rejects(client.grant(dnsGrant()));
  assert.deepEqual(writes,['CreateService']);
});

test('DNS refuses a sibling domain even if configured on the same gateway', async () => {
  const {client, other, writes} = dnsFixture();
  await assert.rejects(client.grant(dnsGrant(other)), /conflict/);
  assert.deepEqual(writes, []);
});

test('DNS rechecks policies after creating the consumer and before binding', async () => {
  const {client, rows, settings, writes} = dnsFixture();
  settings.mutate = () => {
    if (writes.at(-1) === 'CreateConsumer') rows.ListPolicies.find(p=>p.className==='Authentication').config = '{}';
  };
  await assert.rejects(client.grant(dnsGrant()), /conflict/);
  assert.equal(rows.QueryConsumerAuthorizationRules.length, 0);
});

test('DNS lost grant withdrawal can inspect the deployed backend without prior IDs or key', async () => {
  const {client, rows} = dnsFixture();
  await client.grant(dnsGrant());
  await client.revoke(input);
  assert.equal(rows.QueryConsumerAuthorizationRules.length, 0);
});

for (const drift of ['service','path','domain','status']) {
  test('DNS rechecks route after consumer creation: ' + drift, async () => {
    const { client, settings, writes, rows } = dnsFixture();
    settings.mutate = () => {
      if (writes.at(-1) !== 'CreateConsumer') return;
      const row = rows.ListHttpApiRoutes[0];
      if (drift === 'service') row.backend.services[0].serviceId = 'other';
      if (drift === 'path') row.match.path.type = 'Prefix';
      if (drift === 'domain') row.domainInfos[0].domainId = 'other';
      if (drift === 'status') row.deployStatus = 'DeployedWithChanges';
    };
    await assert.rejects(client.grant(dnsGrant()), /conflict|unconfirmed/);
    assert.deepEqual(rows.QueryConsumerAuthorizationRules, []);
  });
}

const priorOrigin = {
  endpoint: 'https://' + privateHost, appEnvironmentId: targetAppEnvironmentId,
  appId: '00000000-0000-0000-0000-000000000011', secretId: '00000000-0000-0000-0000-000000000012',
  attemptId: '00000000-0000-0000-0000-000000000013', bindingRevision: '17',
  functionName: 'provider', triggerId: 'trigger', specVersion: 1, credentialRevision: 1,
};
const resetOrigin = { ...priorOrigin, credentialRevision: 2, attemptId: '00000000-0000-0000-0000-000000000014' };

for (const draft of [true,false]) {
  test('first DNS grant loses ACK and rotates from verified prior origin: draft=' + draft, async () => {
    const { client, settings, writes, rows } = dnsFixture();
    const grant = { ...dnsGrant(), originBinding: priorOrigin };
    if (draft) {
      settings.deny = 'DeployHttpApi';
      await assert.rejects(client.grant(grant), /denied/);
      settings.deny = '';
    } else await client.grant(grant);
    const before = writes.length;
    const reset = { ...dnsGrant(privateHost, targetAppEnvironmentId, nextKey), originBinding: resetOrigin };
    for (const mismatch of [{appEnvironmentId:priorOrigin.appId}, {appId:priorOrigin.secretId}, {triggerId:'other'},
      {endpoint:'https://other.cn-hangzhou-vpc.fcapp.run'}, {secretId:priorOrigin.appId}, {functionName:'other'},
      {credentialRevision:2}, {credentialRevision:3}, {specVersion:2}, {attemptId: ''}, {bindingRevision: '0'}]) {
      await assert.rejects(client.grant({...reset, previousPendingOrigins: [{...priorOrigin, ...mismatch}]}), /conflict/);
    }
    await assert.rejects(client.grant({...reset, previousPendingOrigins: []}), /conflict/);
    assert.equal(writes.length, before);
    settings.timeout = 'UpdatePolicy';
    assert.deepEqual(await client.grant({...reset, previousPendingOrigins: [priorOrigin]}), ids);
    assert.equal(writes.filter(w => w === 'UpdatePolicy').length, 1);
    const header = rows.ListPolicies.find(p => p.className === 'HeaderModify');
    assert.equal(JSON.parse(header.config).headerOpItems[1].value, nextKey);
  });
}

test('DNS refuses to confirm a rule if its route changed during the bind', async () => {
  const { client, settings, writes, rows } = dnsFixture();
  settings.mutate = () => {
    if (writes.at(-1) === 'CreateConsumerAuthorizationRules') rows.ListHttpApiRoutes[0].match.path.type = 'Prefix';
  };
  await assert.rejects(client.grant(dnsGrant()), /conflict/);
  assert.equal(rows.QueryConsumerAuthorizationRules.length, 0);
});
