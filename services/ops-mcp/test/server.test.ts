import { createToolRouter } from '../src/tools.js';
import { createSlsTool } from '../src/sls.js';
import { codexMetadataProxy } from '../src/cimd.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import type { OpsPolicy } from '../src/policy.js';
import type { InitializeResult, ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import { createHandler, loadConfig } from '../src/server.js';

const config = {
  issuer: 'https://auth.example.test/orgs/ops',
  resource: 'https://mcp.example.test',
  jwksUri: 'https://auth.example.test/.well-known/jwks',
  corpId: 'wwcorpa',
  policyPath: '/unused',
};
const identity = { corpId: 'wwcorpa', userId: 'alice', subject: 'wecom:wwcorpa:alice', authEpoch: 1, scopes: new Set(['ops:read']) };
let policy: OpsPolicy = { members: [{ corpId: 'wwcorpa', userId: 'alice', subject: 'wecom:wwcorpa:alice', authEpoch: 1, roles: ['maintainer'] }] };

test('HTTP MCP challenges unauthenticated requests and denies hidden direct calls', async () => {
  const audits: Record<string, unknown>[] = [];
  const server = http.createServer(createHandler(config, {
    verify: async (header) => {
      if (header !== 'Bearer good') throw new Error('invalid token');
      return identity;
    },
    loadPolicy: async () => policy,
    tools: createToolRouter(undefined, createSlsTool(async () => ({ complete: false, rows: [{
      __time__: Math.floor(Date.now() / 1000) - 60, '__tag__:_namespace_': 'teamclu-prod', '__tag__:_container_name_': 'cloud-api',
      '__tag__:_pod_name_': 'cloud-api-abc-12345', _source_: 'stdout', content: 'raw fixture message',
    }] }))),
    audit: (record) => audits.push(record),
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const metadata = await fetch(`${base}/.well-known/oauth-protected-resource`);
    assert.equal((await metadata.json() as { resource: string }).resource, config.resource);
    const unauth = await fetch(`${base}/mcp`, { method: 'POST' });
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get('www-authenticate') ?? '', /resource_metadata=/);
    const product = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: 'Bearer product' } });
    assert.equal(product.status, 401);
    type ToolResult = { isError?: boolean; content: Array<{ text: string }> };
    async function request<T = ToolResult>(id: number, method: string, params: Record<string, unknown>) {
      const response = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer good',
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      assert.equal(response.status, 200);
      return await response.json() as { result: T };
    }
    const init = await request<InitializeResult>(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    assert.equal(init.result.serverInfo.name, 'teamclu-ops-mcp');
    const listed = await request<ListToolsResult>(2, 'tools/list', {});
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), ['get_service_health']);
    const denied = await request(3, 'tools/call', {
      name: 'apply_migration', arguments: { environment: 'isolated' },
    });
    assert.equal(denied.result.isError, true);
    assert.match(denied.result.content[0].text, /forbidden/);
    const spoofed = await request(7, 'tools/call', {
      name: 'Bearer secret-value', arguments: { environment: 'isolated' },
    });
    assert.equal(spoofed.result.isError, true);
    const ok = await request(4, 'tools/call', {
      name: 'get_service_health', arguments: {},
    });
    assert.equal(ok.result.isError, undefined);
    const slsDenied = await request(9, 'tools/call', {
      name: 'query_sls_logs', arguments: { service: 'cloud-api', search: 'unlogged search text' },
    });
    assert.equal(slsDenied.result.isError, true);
    assert.equal(slsDenied.result.content[0].text, 'forbidden');
    const deniedAudit = audits.find((record) => record.tool === 'query_sls_logs' && record.result === 'denied');
    assert.equal(deniedAudit?.service, 'cloud-api');
    assert.doesNotMatch(JSON.stringify(deniedAudit), /unlogged search text/);
    policy = { members: [{ ...identity, roles: ['prod_ops'] }] };
    const queried = await request(8, 'tools/call', {
      name: 'query_sls_logs', arguments: { service: 'cloud-api', search: 'unlogged search text' },
    });
    assert.match(queried.result.content[0].text, /raw fixture message/);
    const slsAudit = audits.find((record) => record.tool === 'query_sls_logs' && record.result === 'partial');
    assert.equal(slsAudit?.backend, 'sls');
    assert.equal(slsAudit?.service, 'cloud-api');
    assert.equal(slsAudit?.count, 1);
    assert.equal(slsAudit?.result, 'partial');
    assert.doesNotMatch(JSON.stringify(slsAudit), /unlogged search text|raw fixture message/);
    policy = { members: [] };
    const revokedList = await request<ListToolsResult>(5, 'tools/list', {});
    assert.equal(revokedList.result.tools.length, 0);
    const revokedCall = await request(6, 'tools/call', {
      name: 'get_service_health', arguments: {},
    });
    assert.equal(revokedCall.result.isError, true);
    assert.match(revokedCall.result.content[0].text, /forbidden/);
    assert.equal(audits.find((a) => a.tool === 'unknown_tool')?.result, 'denied');
    assert.ok(audits.every((a) => !JSON.stringify(a).includes('Bearer good') &&
      !JSON.stringify(a).includes('Bearer secret-value')));
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('configuration reads a private Studio endpoint from the environment', () => {
  const prodStudioUrl = 'http://studio-reader.prod.svc.cluster.local:3000/api/mcp';
  const env = {
    OPS_MCP_RESOURCE: 'https://mcp.example.test/mcp',
    OPS_MCP_WECOM_AGENT_ID: '123',
    OPS_MCP_WECOM_SECRET: 'test-secret',
    OPS_MCP_OAUTH_COOKIE_KEY: 'a'.repeat(43),
    OPS_MCP_OAUTH_JWKS_PATH: '/jwks.json',
    OPS_MCP_CORP_ID: 'ww_test'.replace('_', ''),
    OPS_MCP_POLICY_PATH: '/policy.json',
    OPS_MCP_STUDIO_URL: prodStudioUrl,
    OPS_MCP_CIMD_PROXY: codexMetadataProxy,
  };
  assert.equal(loadConfig(env).issuer, 'https://mcp.example.test');
  assert.equal(loadConfig(env).studioUrl.href, prodStudioUrl);
  assert.equal(loadConfig(env).cimdProxy, codexMetadataProxy);
  assert.equal(loadConfig(env).workloadImages, undefined);
  assert.throws(() => loadConfig({ ...env, OPS_MCP_WORKLOAD_IMAGES_ENABLED: 'true' }), /Hangzhou Dev or Prod/);
  const production = { ...env, OPS_MCP_RESOURCE: 'https://ops-mcp.teamclu.cn/mcp' };
  assert.equal(loadConfig({ ...production, OPS_MCP_WORKLOAD_IMAGES_ENABLED: 'true' }).workloadImages, 'prod');
  assert.equal(loadConfig({
    ...env, OPS_MCP_RESOURCE: 'https://ops-mcp.dev.teamclu.cn/mcp',
    OPS_MCP_STUDIO_URL: 'http://studio.teamclu-dev.svc.cluster.local/api/mcp', OPS_MCP_WORKLOAD_IMAGES_ENABLED: 'true',
  }).workloadImages, 'dev');
  assert.throws(() => loadConfig({ ...production, OPS_MCP_WORKLOAD_IMAGES_ENABLED: 'yes' }),
    /OPS_MCP_WORKLOAD_IMAGES_ENABLED/);
  assert.equal(loadConfig(env).sls, undefined);
  assert.equal(loadConfig(env).oauthDatabaseUrl, undefined);
  const databaseUrl = 'postgresql://ops_mcp:fixture-password@postgres.example.test:5432/teamclu_platform?sslmode=require';
  assert.equal(loadConfig({ ...env, OPS_MCP_OAUTH_DATABASE_URL: databaseUrl }).oauthDatabaseUrl, databaseUrl);
  assert.throws(() => loadConfig({ ...env, OPS_MCP_OAUTH_DATABASE_URL: 'https://fixture-password@example.test' }),
    { message: 'invalid OPS_MCP_OAUTH_DATABASE_URL' });
  const devStudio = 'http://studio-replica.teamclu-dev.svc.cluster.local:8080/api/mcp';
  const dev = { ...env, OPS_MCP_RESOURCE: 'https://ops-mcp.dev.teamclu.cn/mcp' };
  assert.equal(loadConfig({ ...dev, OPS_MCP_STUDIO_URL: devStudio }).studioUrl.href, devStudio);
  assert.throws(() => loadConfig(dev), /teamclu-dev/);
  const prodRead = 'postgresql://teamclu_prod_ops_mcp_reader@prod.example.test/teamclu_platform';
  const devConfig = { ...dev, OPS_MCP_STUDIO_URL: devStudio };
  const endpoint = 'pgm-bp1611o8377gf3x6.rwlb.rds.aliyuncs.com:5432/teamclu_platform';
  const devRead = `postgresql://teamclu_dev_ops_mcp_reader@${endpoint}`;
  const reader = `postgresql://teamclu_ops_mcp_reader@${endpoint}?sslmode=disable`;
  const oauth = `postgresql://teamclu_ops_mcp@${endpoint}`;
  assert.equal(loadConfig({ ...devConfig, OPS_MCP_READ_DATABASE_URL: reader,
    OPS_MCP_OAUTH_DATABASE_URL: oauth }).readDatabaseRole, 'teamclu_ops_mcp_reader');
  for (const invalid of [oauth, reader.replace(endpoint, 'prod.example.test/teamclu_platform'),
    reader.replace('5432', '5433'), reader.replace('teamclu_platform', 'postgres'), reader + '&host=other']) {
    assert.throws(() => loadConfig({ ...devConfig, OPS_MCP_READ_DATABASE_URL: invalid }), /OPS_MCP_READ_DATABASE_URL/);
  }
  assert.throws(() => loadConfig({ ...production, OPS_MCP_READ_DATABASE_URL: reader }), /OPS_MCP_READ_DATABASE_URL/);
  const oldOAuth = oauth.replace('teamclu_ops_mcp@', 'teamclu_dev_ops_mcp@');
  assert.equal(loadConfig({ ...devConfig, OPS_MCP_READ_DATABASE_URL: reader,
    OPS_MCP_OAUTH_DATABASE_URL: oldOAuth }).oauthDatabaseUrl, oldOAuth);
  for (const invalid of [reader, devRead, oauth.replace('5432', '5433'), oauth + '?user=other',
    oldOAuth.replace(endpoint, 'prod.example.test/teamclu_platform'), oauth.replace('teamclu_ops_mcp@', 'teamclu_prod_ops_mcp@')]) {
    assert.throws(() => loadConfig({ ...devConfig, OPS_MCP_OAUTH_DATABASE_URL: invalid }), /OPS_MCP_OAUTH_DATABASE_URL/);
  }
  assert.equal(loadConfig({ ...devConfig, OPS_MCP_READ_DATABASE_URL: devRead }).readDatabaseUrl, devRead);
  assert.equal(loadConfig({ ...production, OPS_MCP_READ_DATABASE_URL: prodRead }).readDatabaseUrl, prodRead);
  assert.throws(() => loadConfig({ ...devConfig, OPS_MCP_READ_DATABASE_URL: prodRead }), /OPS_MCP_READ_DATABASE_URL/);
  assert.throws(() => loadConfig({ ...production, OPS_MCP_READ_DATABASE_URL: devRead }), /OPS_MCP_READ_DATABASE_URL/);
  const devWithSls = { ...dev, OPS_MCP_STUDIO_URL: devStudio, OPS_MCP_SLS_ENABLED: 'true' };
  assert.throws(() => loadConfig(devWithSls), /OPS_MCP_SLS_PROJECT/);
  assert.throws(() => loadConfig({ ...devWithSls, OPS_MCP_SLS_PROJECT: 'teamclu-prod-logs-1664167993086068' }),
    /OPS_MCP_SLS_PROJECT/);
  assert.deepEqual(loadConfig({ ...devWithSls, OPS_MCP_SLS_PROJECT: 'teamclu-dev-logs-1664167993086068' }).sls, {
    namespace: 'teamclu-dev', project: 'teamclu-dev-logs-1664167993086068',
  });
  assert.deepEqual(loadConfig({ ...env, OPS_MCP_SLS_ENABLED: 'true' }).sls, {
    namespace: 'teamclu-prod', project: 'teamclu-prod-logs-1664167993086068',
  });
  assert.throws(() => loadConfig({ ...env, OPS_MCP_SLS_ENABLED: 'typo' }), /OPS_MCP_SLS_ENABLED/);
  assert.throws(() => loadConfig({ ...env, OPS_MCP_CIMD_PROXY: undefined }), /missing OPS_MCP_CIMD_PROXY/);
  assert.throws(() => loadConfig({ ...env, OPS_MCP_CIMD_PROXY: 'http://example.test:7890' }), /private metadata proxy/);
  for (const invalidStudio of [
    'http://example.test/api/mcp',
    'http://127.0.0.1/api/mcp',
    'http://studio.dev.svc.cluster.local.example.test/api/mcp',
    'http://user:password@studio.dev.svc.cluster.local/api/mcp',
    'http://studio.dev.svc.cluster.local/api/mcp?token=example',
    'http://studio.dev.svc.cluster.local/admin',
    'not a URL',
  ]) {
    assert.throws(() => loadConfig({ ...env, OPS_MCP_STUDIO_URL: invalidStudio }), /private Studio/);
  }
  assert.throws(() => loadConfig({ ...env, OPS_MCP_STUDIO_URL: undefined }), /missing OPS_MCP_STUDIO_URL/);
  assert.throws(() => loadConfig({ ...env, OPS_MCP_RESOURCE: 'https://mcp.example.test' }));
  assert.throws(() => loadConfig({ ...env, OPS_MCP_CIMD_CLIENT_IDS:
    'https://example.test/oauth/codex/client.json' }));
});
