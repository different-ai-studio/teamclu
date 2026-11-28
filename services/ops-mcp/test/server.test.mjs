import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHandler, loadConfig, verifyReader } from '../src/server.mjs';

const config = {
  issuer: 'https://auth.example.test/orgs/ops',
  resource: 'https://mcp.example.test',
  jwksUri: 'https://auth.example.test/.well-known/jwks',
  corpId: 'corp-a',
  policyPath: '/unused',
};
const identity = { corpId: 'corp-a', userId: 'alice', subject: 'ops/alice', scopes: new Set(['ops:read']) };
let policy = { members: [{ corpId: 'corp-a', userId: 'alice', subject: 'ops/alice', roles: ['maintainer'] }] };

test('HTTP MCP challenges unauthenticated requests and denies hidden direct calls', async () => {
  const audits = [];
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
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const metadata = await fetch(`${base}/.well-known/oauth-protected-resource`);
    assert.equal((await metadata.json()).resource, config.resource);
    const unauth = await fetch(`${base}/mcp`, { method: 'POST' });
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get('www-authenticate'), /resource_metadata=/);
    const product = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: 'Bearer product' } });
    assert.equal(product.status, 401);
    const request = async (id, method, params) => {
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
      return response.json();
    };
    const init = await request(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    assert.equal(init.result.serverInfo.name, 'teamclu-ops-mcp');
    const listed = await request(2, 'tools/list', {});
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
    const revokedList = await request(5, 'tools/list', {});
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
  await assert.doesNotReject(verifyReader({ unsafe: async () => [
    { role: 'teamclu_mcp_reader', read_only: 'on' },
  ] }));
});

test('configuration requires issuer-hosted token introspection', () => {
  const env = {
    OPS_MCP_RESOURCE: 'https://mcp.example.test',
    OPS_MCP_ISSUER: 'https://auth.example.test/orgs/ops',
    OPS_MCP_JWKS_URI: 'https://auth.example.test/.well-known/jwks',
    OPS_MCP_INTROSPECTION_URL: 'https://auth.example.test/api/login/oauth/introspect',
    OPS_MCP_INTROSPECTION_CLIENT_ID: 'resource-client',
    OPS_MCP_INTROSPECTION_CLIENT_SECRET: 'test-secret',
    OPS_MCP_CORP_ID: 'corp-a',
    OPS_MCP_POLICY_PATH: '/policy.json',
    OPS_MCP_ISOLATED_DATABASE_URL: 'postgres://localhost/test',
  };
  assert.equal(loadConfig(env).issuer, env.OPS_MCP_ISSUER);
  assert.throws(() => loadConfig({ ...env, OPS_MCP_INTROSPECTION_URL:
    'https://wrong.example.test/introspect' }));
  assert.throws(() => loadConfig({ ...env, OPS_MCP_INTROSPECTION_CLIENT_SECRET: '' }));
});
