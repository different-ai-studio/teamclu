import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import type { OpsPolicy } from '../src/policy.js';
import type { InitializeResult, ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import { createHandler, loadConfig, verifyReader } from '../src/server.js';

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
    databases: { isolated: { unsafe: async () => [{ filename: 'a.sql', applied_at: 'now' }] } },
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
    assert.equal(listed.result.tools.length, 3);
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
      name: 'list_teamclu_migrations', arguments: { environment: 'isolated' },
    });
    assert.equal(ok.result.isError, undefined);
    policy = { members: [] };
    const revokedList = await request<ListToolsResult>(5, 'tools/list', {});
    assert.equal(revokedList.result.tools.length, 0);
    const revokedCall = await request(6, 'tools/call', {
      name: 'list_teamclu_migrations', arguments: { environment: 'isolated' },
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

test('startup rejects a privileged or writable database connection', async () => {
  await assert.rejects(verifyReader({ unsafe: async () => [{ role: 'postgres', read_only: 'off' }] }));
  await assert.rejects(verifyReader({ unsafe: async () => [{
    database: 'teamclu_platform', role: 'teamclu_mcp_reader', read_only: 'on',
  }] }, 'teamclu_test'));
  await assert.doesNotReject(verifyReader({ unsafe: async () => [
    { role: 'teamclu_mcp_reader', read_only: 'on' },
  ] }));
});

test('configuration pins canonical MCP resource and Codex metadata host', () => {
  const env = {
    OPS_MCP_RESOURCE: 'https://mcp.example.test/mcp',
    OPS_MCP_WECOM_AGENT_ID: '123',
    OPS_MCP_WECOM_SECRET: 'test-secret',
    OPS_MCP_OAUTH_COOKIE_KEY: 'a'.repeat(43),
    OPS_MCP_OAUTH_JWKS_PATH: '/jwks.json',
    OPS_MCP_CORP_ID: 'ww_test'.replace('_', ''),
    OPS_MCP_POLICY_PATH: '/policy.json',
    OPS_MCP_ISOLATED_DATABASE_URL: 'postgres://localhost/test',
  };
  assert.equal(loadConfig(env).issuer, 'https://mcp.example.test');
  assert.throws(() => loadConfig({ ...env, OPS_MCP_RESOURCE: 'https://mcp.example.test' }));
  assert.throws(() => loadConfig({ ...env, OPS_MCP_CIMD_CLIENT_IDS:
    'https://example.test/oauth/codex/client.json' }));
});

test('production mode selects only the private platform reader without database TLS', () => {
  const env = {
    OPS_MCP_RESOURCE: 'https://ops-mcp.teamclu.cn/mcp',
    OPS_MCP_WECOM_AGENT_ID: '123',
    OPS_MCP_WECOM_SECRET: 'fixture-secret',
    OPS_MCP_OAUTH_COOKIE_KEY: 'a'.repeat(43),
    OPS_MCP_OAUTH_JWKS_PATH: '/jwks.json',
    OPS_MCP_CORP_ID: 'wwtest',
    OPS_MCP_POLICY_PATH: '/policy.json',
    OPS_MCP_HTTPS_PROXY: 'http://ops-mcp-egress.teamclu-prod.svc.cluster.local:3128',
  };
  const url = 'postgres://teamclu_mcp_reader@pgm-example.rwlb.rds.aliyuncs.com/teamclu_platform?sslmode=disable';
  assert.equal(loadConfig({ ...env, OPS_MCP_PROD_DATABASE_URL: url }).prodDatabaseUrl, url);
  assert.throws(() => loadConfig({ ...env, OPS_MCP_PROD_DATABASE_URL: url,
    OPS_MCP_HTTPS_PROXY: undefined }), /missing OPS_MCP_HTTPS_PROXY/);
  assert.throws(() => loadConfig({ ...env, OPS_MCP_PROD_DATABASE_URL: url,
    OPS_MCP_HTTPS_PROXY: 'http://proxy.example.test:3128' }), /cluster service/);
  assert.throws(() => loadConfig({ ...env, OPS_MCP_PROD_DATABASE_URL: url,
    OPS_MCP_ISOLATED_DATABASE_URL: 'postgres://localhost/teamclu_test' }));
  assert.throws(() => loadConfig({ ...env, OPS_MCP_PROD_DATABASE_URL: url.replace('disable', 'verify-full') }));
  assert.throws(() => loadConfig({ ...env, OPS_MCP_PROD_DATABASE_URL: url.replace('teamclu_platform', 'other_db') }));
  assert.throws(() => loadConfig({ ...env, OPS_MCP_PROD_DATABASE_URL: url.replace('teamclu_mcp_reader', 'postgres') }));
  assert.throws(() => loadConfig({ ...env, OPS_MCP_PROD_DATABASE_URL: url.replace('.rwlb.rds.aliyuncs.com', '.example.test') }));
});
