import { projectEntryEvidence } from '../../src/lib/app-api/entry-evidence.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { getFunctionForVerification, makeFcOps } from '../../src/lib/app-platform/aliyun/fc.js';
import { originJwks, ORIGIN_VERSION_CLAIM_MAPPING } from '../../src/lib/apps-origin-auth.js';

const TARGET = '3bfbd199-a447-4f56-888a-b5b838211225';

function readbackFixture(scenario: 'alternatives' | 'missing' | 'internet' | 'anonymous' | 'denied' | 'incomplete') {
  const target = { appId: TARGET, slug: 'qa-target' };
  const name = 'qa-target';
  const endpoint = 'https://qa-target.cn-hangzhou-vpc.fcapp.run';
  const config = { activeKey: { version: 'v1', masterKey: randomBytes(32) }, routeDomain: 'origins.example.test' };
  const runtimeOptions: unknown[] = [];
  const client = {
    async getFunctionWithOptions(_name, _request, _headers, runtime) {
      runtimeOptions.push(runtime);
      return { body: { functionName: name } };
    },
    async getTriggerWithOptions(_name, _trigger, _headers, runtime) {
      runtimeOptions.push(runtime);
      return { body: { httpTrigger: { urlIntranet: endpoint }, triggerConfig: JSON.stringify({
        authType: scenario === 'anonymous' ? 'anonymous' : 'jwt', disableURLInternet: scenario === 'missing' ? undefined : scenario !== 'internet',
        authConfig: {
          TokenLookup: 'header:X-Teamclu-Origin-Authorization:Bearer ',
          ClaimPassBy: ORIGIN_VERSION_CLAIM_MAPPING, JWKS: originJwks(config, target.appId),
        },
      }) } };
    },
    async listTriggersWithOptions(_name, _request, _headers, runtime) {
      runtimeOptions.push(runtime);
      if (scenario === 'denied') throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
      return { body: { triggers: scenario === 'alternatives' ? [{ triggerName: 'extra', triggerType: 'http' }] : [] } };
    },
    async listCustomDomainsWithOptions(_request, _headers, runtime) {
      runtimeOptions.push(runtime);
      if (scenario === 'incomplete') {
        return { body: _request.nextToken ? {} : { customDomains: [], nextToken: 'next-page' } };
      }
      return { body: { customDomains: [{ domainName: 'alternate.example.test', routeConfig: { routes: [{ functionName: name }] } }] } };
    },
  };
  const ops = makeFcOps(client, { bucket: 'fixture', role: undefined, region: 'cn-hangzhou', originAuth: config });
  const signal = AbortSignal.timeout(500);
  return { client, name, signal, ops, target, endpoint, runtimeOptions };
}

test('bounded Alibaba readback audits both trigger and custom-domain alternatives', async () => {
  const { client, name, signal, ops, target, endpoint, runtimeOptions } = readbackFixture('alternatives');
  assert.equal((await getFunctionForVerification(client, name, signal)).body.functionName, name);
  const summary = await ops.readPrivateOriginSecurity(name, target, endpoint, signal);
  assert.equal(summary.status, 'drift');
  assert.deepEqual(summary.driftFields, ['extraHttpTriggers', 'customDomainAliases']);
  assert.equal(runtimeOptions.length, 4);
  for (const options of runtimeOptions) {
    assert.deepEqual(options, { connectTimeout: 4000, readTimeout: 8000, autoretry: false, maxAttempts: 1 });
  }
});

for (const [scenario, status, field] of [
  ['internet', 'drift', 'disableURLInternet'],
  ['anonymous', 'drift', 'authConfig.authType'],
  ['denied', 'unavailable', 'listTriggers'],
  ['incomplete', 'unavailable', 'listCustomDomains'],
] as const) {
  test(`private origin readback classifies ${scenario} as ${status} without invoking the App`, async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network request'); });
    const { name, signal, ops, target, endpoint } = readbackFixture(scenario);
    const summary = await ops.readPrivateOriginSecurity(name, target, endpoint, signal);
    assert.equal(summary.status, status);
    assert.deepEqual(summary.driftFields, [field]);
    assert.equal(fetch.mock.callCount(), 0);
  });
}

test('private trigger reports explicit public access separately from an absent setting', async () => {
  for (const scenario of ['internet','missing'] as const) {
    const {name,target,ops,signal,endpoint} = readbackFixture(scenario);
    const summary = await ops.readPrivateOriginSecurity(name,target,endpoint,signal);
    const report = projectEntryEvidence({namespaceReserved:true,guardStatus:'probe_passed'},summary);
    assert.equal(report.originStatus,'drift');
    assert.equal(report.guardStatus,'probe_passed');
    assert.equal(report.reasons.includes('public_url'),scenario==='internet');
  }
});
