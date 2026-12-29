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
const input: ApigGrant = {
  gatewayEnvironmentId, instanceId: 'gw', callerAppEnvironmentId: '00000000-0000-0000-0000-000000000003',
  consumerId: null, serviceId: null, routeId: null, ruleId: null, routeKey, current: async () => true,
  route: { gatewayEnvironmentId, targetAppEnvironmentId, method: 'GET', path, host, routeKey,
    backend: { region: config.region, accountId: '123', functionName: 'provider', qualifier: '4', serviceTls: 'SIMPLE' } },
  apiKey: 'x'.repeat(43),
};
const ids = { consumerId: 'cs', serviceId: 'svc', routeId: 'rt', ruleId: 'rule' };

function fixture() {
  const rows: Record<string, any[]> = { ListConsumers: [], ListServices: [], ListHttpApiRoutes: [],
    ListPolicies: [], QueryConsumerAuthorizationRules: [] };
  const writes: string[] = [];
  const settings = { duplicate: '', timeout: '', deny: '', throttle: 0, mutate: () => {} };
  const call: ApigCall = async ({ action, method, pathname, body: b, query }) => {
    if (action === settings.deny) throw { statusCode: 403, message: input.apiKey };
    if (settings.throttle-- > 0) throw { statusCode: 429 };
    if (method === 'GET') {
      if (action === 'GetConsumer') return { data: rows.ListConsumers[0] };
      const all = rows[action];
      const offset = Number(query.pageNumber) - 1;
      return { code: 'Ok', data: { items: all.slice(offset, offset + 1), totalSize: all.length } };
    }
    writes.push(action);
    let data: any;
    if (action === 'CreateConsumer') {
      rows.ListConsumers.push({ ...b, apiKeyIdentityConfig: b.apikeyIdentityConfig, consumerId: 'cs' });
      data = { consumerId: 'cs' };
    } else if (action === 'CreateService') {
      rows.ListServices.push({ ...b.serviceConfigs[0], gatewayId: b.gatewayId, sourceType: b.sourceType, serviceId: 'svc' });
      data = { serviceIds: ['svc'] };
    } else if (action === 'CreateHttpApiRoute') {
      rows.ListHttpApiRoutes.push({ name: b.name, description: b.description, match: b.match,
        domainInfos: [{ domainId: b.domainIds[0], name: host }], backend: b.backendConfig,
        routeId: 'rt', deployStatus: 'NotDeployed' });
      data = { routeId: 'rt' };
    } else if (action === 'CreateAndAttachPolicy') {
      rows.ListPolicies.push({ name: b.name, policyId: b.className, className: b.className, config: b.config,
        attachments: [{ policyAttachmentId: 'pa', attachResourceType: b.attachResourceType,
          attachResourceId: b.attachResourceIds[0], gatewayId: b.gatewayId, environmentId: b.environmentId }] });
      data = { policyId: b.className };
    } else if (action === 'DeployHttpApi') {
      rows.ListHttpApiRoutes[0].deployStatus = 'Deployed';
      rows.ListHttpApiRoutes[0].environmentInfo = { environmentId: 'env', gatewayInfo: { gatewayId: 'gw' } };
    } else if (action === 'CreateConsumerAuthorizationRules') {
      const rule = b.authorizationRules[0];
      rows.QueryConsumerAuthorizationRules.push({ ...rule, consumerAuthorizationRuleId: 'rule',
        resourceId: rule.resourceIdentifier.resourceId, apiInfo: { httpApiId: rule.resourceIdentifier.parentResourceId },
        environmentInfo: { environmentId: rule.resourceIdentifier.environmentId },
        gatewayInfo: { gatewayId: rule.resourceIdentifier.gatewayId } });
      data = { consumerAuthorizationRuleIds: ['rule'] };
    } else if (action === 'RemoveConsumerAuthorizationRule') {
      rows.QueryConsumerAuthorizationRules = rows.QueryConsumerAuthorizationRules.filter(
        row => pathname !== '/v1/authorization-rules/' + row.consumerAuthorizationRuleId);
    } else throw Error(action);
    settings.mutate();
    if (action === settings.duplicate) throw { statusCode: 409 };
    if (action === settings.timeout) throw { code: 'ETIMEDOUT', message: input.apiKey };
    return { code: 'Ok', data };
  };
  return { client: createApigClient(config, call), writes, rows, settings, call };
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
