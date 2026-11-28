import http from 'node:http';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { challenge, createTokenVerifier, resourceMetadata } from './auth.mjs';
import { loadPolicy, TOOL_ROLES } from './policy.mjs';
import { callTool, listTools } from './tools.mjs';

export function loadConfig(env = process.env) {
  const required = ['OPS_MCP_RESOURCE', 'OPS_MCP_ISSUER', 'OPS_MCP_JWKS_URI',
    'OPS_MCP_CORP_ID', 'OPS_MCP_POLICY_PATH', 'OPS_MCP_ISOLATED_DATABASE_URL',
    'OPS_MCP_INTROSPECTION_URL', 'OPS_MCP_INTROSPECTION_CLIENT_ID', 'OPS_MCP_INTROSPECTION_CLIENT_SECRET'];
  for (const key of required) if (!env[key]) throw new Error(`missing ${key}`);
  const resource = new URL(env.OPS_MCP_RESOURCE);
  const issuer = new URL(env.OPS_MCP_ISSUER);
  const jwksUri = new URL(env.OPS_MCP_JWKS_URI);
  const introspectionUrl = new URL(env.OPS_MCP_INTROSPECTION_URL);
  if (resource.protocol !== 'https:' || issuer.protocol !== 'https:' ||
      jwksUri.protocol !== 'https:' || introspectionUrl.protocol !== 'https:' ||
      jwksUri.origin !== issuer.origin || introspectionUrl.origin !== issuer.origin) {
    throw new Error('OAuth URLs must use HTTPS and issuer-hosted validation endpoints');
  }
  return {
    resource: resource.href.replace(/\/$/, ''),
    issuer: issuer.href.replace(/\/$/, ''),
    jwksUri: jwksUri.href,
    introspectionUrl: introspectionUrl.href,
    introspectionClientId: env.OPS_MCP_INTROSPECTION_CLIENT_ID,
    introspectionClientSecret: env.OPS_MCP_INTROSPECTION_CLIENT_SECRET,
    corpId: env.OPS_MCP_CORP_ID,
    policyPath: env.OPS_MCP_POLICY_PATH,
    port: Number(env.PORT ?? 3000),
    isolatedDatabaseUrl: env.OPS_MCP_ISOLATED_DATABASE_URL,
    prodDatabaseUrl: env.OPS_MCP_PROD_DATABASE_URL,
  };
}

export async function verifyReader(db) {
  const rows = await db.unsafe(
    "SELECT current_user AS role, current_setting('default_transaction_read_only') AS read_only",
  );
  if (rows[0]?.role !== 'teamclu_mcp_reader' || rows[0]?.read_only !== 'on') {
    throw new Error('MCP database must use the dedicated read-only role');
  }
}

export function createHandler(config, dependencies) {
  const verify = dependencies.verify ?? createTokenVerifier(config);
  const load = dependencies.loadPolicy ?? (() => loadPolicy(config.policyPath));
  const databases = dependencies.databases;
  const audit = dependencies.audit ?? ((record) => console.info(JSON.stringify(record)));
  return async (req, res) => {
    const requestId = randomUUID();
    const started = Date.now();
    const pathname = new URL(req.url ?? '/', config.resource).pathname;
    if (req.method === 'GET' && pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(resourceMetadata(config)));
      return;
    }
    if (req.method === 'GET' && pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    if (pathname !== '/mcp') { res.writeHead(404).end(); return; }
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
      const environment = 'isolated';
      try {
        const policy = await load();
        const tools = listTools(identity, environment, policy);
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
          tool: auditTool, environment: typeof environment === 'string' && ['isolated', 'prod'].includes(environment) ? environment : 'invalid', result: error.message === 'forbidden' ? 'denied' : 'error',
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

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const config = loadConfig();
  const databases = {
    isolated: postgres(config.isolatedDatabaseUrl, { max: 2, idle_timeout: 5 }),
  };
  if (config.prodDatabaseUrl) {
    databases.prod = postgres(config.prodDatabaseUrl, { max: 2, idle_timeout: 5 });
  }
  await Promise.all(Object.values(databases).map(verifyReader));
  http.createServer(createHandler(config, { databases })).listen(config.port);
}
