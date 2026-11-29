import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { challenge, resourceMetadata } from './auth.mjs';
import { createOAuth } from './oauth.mjs';
import { loadPolicy, TOOL_ROLES } from './policy.mjs';
import { callTool, listTools } from './tools.mjs';

export function loadConfig(env = process.env) {
  const required = ['OPS_MCP_RESOURCE', 'OPS_MCP_CORP_ID', 'OPS_MCP_WECOM_AGENT_ID',
    'OPS_MCP_WECOM_SECRET', 'OPS_MCP_POLICY_PATH', 'OPS_MCP_ISOLATED_DATABASE_URL',
    'OPS_MCP_OAUTH_COOKIE_KEY', 'OPS_MCP_OAUTH_JWKS_PATH'];
  for (const key of required) if (!env[key]) throw new Error(`missing ${key}`);
  const resource = new URL(env.OPS_MCP_RESOURCE);
  if (resource.protocol !== 'https:' || resource.href !== `${resource.origin}/mcp`) {
    throw new Error('OPS_MCP_RESOURCE must be the canonical HTTPS /mcp URL');
  }
  if (!/^ww[a-zA-Z0-9]+$/.test(env.OPS_MCP_CORP_ID) ||
      !/^\d+$/.test(env.OPS_MCP_WECOM_AGENT_ID) ||
      !/^[a-zA-Z0-9_-]{43,}$/.test(env.OPS_MCP_OAUTH_COOKIE_KEY)) {
    throw new Error('invalid WeCom identifiers or OAuth cookie key');
  }
  const cimdClientIds = (env.OPS_MCP_CIMD_CLIENT_IDS ??
    'https://chatgpt.com/oauth/codex/client.json').split(',').map((id) => id.trim());
  if (cimdClientIds.some((id) => {
    const url = new URL(id);
    return url.origin !== 'https://chatgpt.com' || url.href !== id ||
      !url.pathname.startsWith('/oauth/') || !url.pathname.endsWith('/client.json') ||
      url.username || url.password || url.search || url.hash;
  })) throw new Error('invalid Codex client metadata URL');
  return {
    resource: resource.href,
    issuer: resource.origin,
    corpId: env.OPS_MCP_CORP_ID,
    wecomAgentId: env.OPS_MCP_WECOM_AGENT_ID,
    wecomSecret: env.OPS_MCP_WECOM_SECRET,
    cookieKey: env.OPS_MCP_OAUTH_COOKIE_KEY,
    jwksPath: env.OPS_MCP_OAUTH_JWKS_PATH,
    cimdClientIds,
    policyPath: env.OPS_MCP_POLICY_PATH,
    port: Number(env.PORT ?? 3000),
    isolatedDatabaseUrl: env.OPS_MCP_ISOLATED_DATABASE_URL,
    restrictedTestDatabaseUrl: env.OPS_MCP_RESTRICTED_TEST_DATABASE_URL,
  };
}

export async function verifyReader(db, expectedDatabase) {
  const rows = await db.unsafe(
    "SELECT current_database() AS database, current_user AS role, current_setting('default_transaction_read_only') AS read_only",
  );
  if (rows[0]?.role !== 'teamclu_mcp_reader' || rows[0]?.read_only !== 'on' ||
      (expectedDatabase && rows[0]?.database !== expectedDatabase)) {
    throw new Error('MCP database must use the dedicated read-only role');
  }
}

export function createHandler(config, dependencies) {
  const load = dependencies.loadPolicy ?? (() => loadPolicy(config.policyPath));
  const databases = dependencies.databases;
  const oauth = dependencies.oauth ?? (dependencies.verify ? undefined :
    createOAuth(config, { loadPolicy: load }));
  const verify = dependencies.verify ?? oauth.verify;
  const audit = dependencies.audit ?? ((record) => console.info(JSON.stringify(record)));
  return async (req, res) => {
    const requestId = randomUUID();
    const started = Date.now();
    let url;
    try {
      url = new URL(req.url ?? '/', config.issuer);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const { pathname } = url;
    if (req.method === 'GET' && ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'].includes(pathname)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(resourceMetadata(config)));
      return;
    }
    if (req.method === 'GET' && pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    if (pathname !== '/mcp') {
      const oauthRoute = ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration',
        '/auth', '/jwks', '/token', '/token/revocation', '/oauth/wecom'].includes(pathname) ||
        /^\/auth\/[a-zA-Z0-9_-]+$/.test(pathname);
      if (oauth && oauthRoute) {
        // There is one external issuer. Never derive it from caller-supplied forwarding headers.
        req.headers['x-forwarded-proto'] = 'https';
        req.headers['x-forwarded-host'] = new URL(config.issuer).host;
        return oauth.handler(req, res, url);
      }
      res.writeHead(404).end();
      return;
    }
    let identity;
    try {
      identity = await verify(req.headers.authorization);
    } catch {
      audit({ requestId, tool: 'mcp', environment: 'invalid', result: 'unauthorized',
        durationMs: Date.now() - started });
      res.writeHead(401, { 'WWW-Authenticate': challenge(config) }).end();
      return;
    }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
    const server = new Server({ name: 'teamclu-ops-mcp', version: '0.1.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const environment = 'configured';
      try {
        const policy = await load();
        const tools = listTools(identity, Object.keys(databases), policy);
        audit({ requestId, corpId: identity.corpId, userId: identity.userId,
          tool: 'tools/list', environment, result: tools.length ? 'allowed' : 'denied',
          count: tools.length, durationMs: Date.now() - started });
        return { tools };
      } catch {
        audit({ requestId, corpId: identity.corpId, userId: identity.userId,
          tool: 'tools/list', environment, result: 'error',
          durationMs: Date.now() - started });
        throw new Error('internal_error');
      }
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name;
      const auditTool = Object.hasOwn(TOOL_ROLES, name) ? name : 'unknown_tool';
      const args = request.params.arguments ?? {};
      const environment = args.environment;
      try {
        const policy = await load();
        const result = await callTool(identity, name, args, policy, databases);
        audit({ requestId, corpId: identity.corpId, userId: identity.userId,
          tool: auditTool, environment, result: 'allowed', durationMs: Date.now() - started });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        audit({ requestId, corpId: identity.corpId, userId: identity.userId,
          tool: auditTool, environment: typeof environment === 'string' && Object.hasOwn(databases, environment) ? environment : 'invalid', result: error.message === 'forbidden' ? 'denied' : 'error',
          durationMs: Date.now() - started });
        return { isError: true, content: [{ type: 'text', text: ['forbidden', 'invalid_arguments', 'environment_unavailable'].includes(error.message) ? error.message : 'internal_error' }] };
      }
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    } finally {
      await server.close();
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig();
  const databases = {
    isolated: postgres(config.isolatedDatabaseUrl, { max: 2, idle_timeout: 5 }),
  };
  if (config.restrictedTestDatabaseUrl) {
    databases.restricted_test = postgres(config.restrictedTestDatabaseUrl, { max: 2, idle_timeout: 5 });
  }
  config.jwks = JSON.parse(await readFile(config.jwksPath, 'utf8'));
  await loadPolicy(config.policyPath);
  await verifyReader(databases.isolated, 'teamclu_test');
  if (databases.restricted_test) {
    await verifyReader(databases.restricted_test, 'teamclu_mcp_restricted_test');
  }
  http.createServer(createHandler(config, { databases })).listen(config.port);
}
