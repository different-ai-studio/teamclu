import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { getFunctionForVerification, makeFcOps } from '../../src/lib/app-platform/aliyun/fc.js';
import { originJwks, ORIGIN_VERSION_CLAIM_MAPPING } from '../../src/lib/apps-origin-auth.js';

const TARGET = '3bfbd199-a447-4f56-888a-b5b838211225';

test('bounded Alibaba readback audits both trigger and custom-domain alternatives', async () => {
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
        authType: 'jwt', disableURLInternet: true,
        authConfig: {
          TokenLookup: 'header:X-Teamclu-Origin-Authorization:Bearer ',
          ClaimPassBy: ORIGIN_VERSION_CLAIM_MAPPING, JWKS: originJwks(config, target.appId),
        },
      }) } };
    },
    async listTriggersWithOptions(_name, _request, _headers, runtime) {
      runtimeOptions.push(runtime);
      return { body: { triggers: [{ triggerName: 'extra', triggerType: 'http' }] } };
    },
    async listCustomDomainsWithOptions(_request, _headers, runtime) {
      runtimeOptions.push(runtime);
      return { body: { customDomains: [{ domainName: 'alternate.example.test', routeConfig: { routes: [{ functionName: name }] } }] } };
    },
  };
  const ops = makeFcOps(client, { bucket: 'fixture', role: undefined, region: 'cn-hangzhou', originAuth: config });
  const signal = AbortSignal.timeout(500);
  assert.equal((await getFunctionForVerification(client, name, signal)).body.functionName, name);
  const summary = await ops.readPrivateOriginSecurity(name, target, endpoint, signal);
  assert.equal(summary.status, 'drift');
  assert.deepEqual(summary.driftFields, ['extraHttpTriggers', 'customDomainAliases']);
  assert.equal(runtimeOptions.length, 4);
  for (const options of runtimeOptions) {
    assert.deepEqual(options, { connectTimeout: 4000, readTimeout: 8000, autoretry: false, maxAttempts: 1 });
  }
});
