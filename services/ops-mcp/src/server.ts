import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { challenge, resourceMetadata, type ResourceConfig } from './auth.js';
import { createOAuth, type OAuthConfig } from './oauth.js';
import { createOutbound } from './outbound.js';
import { createWeCom } from './wecom.js';
import { loadPolicy, TOOL_ROLES, type OpsIdentity, type OpsPolicy } from './policy.js';
import { callTool, listTools, type Databases, type QueryDatabase } from './tools.js';

type OAuthHandler = ReturnType<typeof createOAuth>;
type VerifyAccess = (header?: string) => Promise<OpsIdentity>;
type HandlerDependencies = {
  databases: Databases;
  loadPolicy?: () => Promise<OpsPolicy>;
  audit?: (record: Record<string, unknown>) => void;
} & ({ oauth: OAuthHandler; verify?: never } | { oauth?: never; verify: VerifyAccess });

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  function required(key: string): string {
    const value = env[key];
    if (!value) throw new Error(`missing ${key}`);
    return value;
  }
  const corpId = required('OPS_MCP_CORP_ID');
  const wecomAgentId = required('OPS_MCP_WECOM_AGENT_ID');
  const cookieKey = required('OPS_MCP_OAUTH_COOKIE_KEY');
  const resource = new URL(required('OPS_MCP_RESOURCE'));
  if (resource.protocol !== 'https:' || resource.href !== `${resource.origin}/mcp`) {
    throw new Error('OPS_MCP_RESOURCE must be the canonical HTTPS /mcp URL');
  }
  if (!/^ww[a-zA-Z0-9]+$/.test(corpId) ||
      !/^\d+$/.test(wecomAgentId) ||
      !/^[a-zA-Z0-9_-]{43,}$/.test(cookieKey)) {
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
  const prodDatabaseUrl = env.OPS_MCP_PROD_DATABASE_URL;
  const isolatedDatabaseUrl = env.OPS_MCP_ISOLATED_DATABASE_URL;
  const restrictedTestDatabaseUrl = env.OPS_MCP_RESTRICTED_TEST_DATABASE_URL;
  const httpsProxyUrl = prodDatabaseUrl ? required('OPS_MCP_HTTPS_PROXY') : env.OPS_MCP_HTTPS_PROXY;
  if (httpsProxyUrl) {
    const proxy = new URL(httpsProxyUrl);
    if (proxy.protocol !== 'http:' || proxy.port !== '3128' ||
        !/^[a-z0-9-]+\.[a-z0-9-]+\.svc\.cluster\.local$/.test(proxy.hostname) ||
        proxy.href !== `${proxy.origin}/`) {
      throw new Error('OPS_MCP_HTTPS_PROXY must target a cluster service on port 3128');
    }
  }
  if (prodDatabaseUrl) {
    if (isolatedDatabaseUrl || restrictedTestDatabaseUrl) {
      throw new Error('production and synthetic database settings are mutually exclusive');
    }
    const database = new URL(prodDatabaseUrl);
    if (!['postgres:', 'postgresql:'].includes(database.protocol) ||
        !/^pgm-[a-z0-9-]+\.rwlb\.rds\.aliyuncs\.com$/.test(database.hostname) ||
        database.username !== 'teamclu_mcp_reader' ||
        database.pathname !== '/teamclu_platform' || database.search !== '?sslmode=disable' ||
        database.hash) {
      throw new Error('production requires the platform reader on the private RDS endpoint and sslmode=disable');
    }
  } else {
    required('OPS_MCP_ISOLATED_DATABASE_URL');
  }
  return {
    resource: resource.href,
    issuer: resource.origin,
    corpId,
    wecomAgentId,
    wecomSecret: required('OPS_MCP_WECOM_SECRET'),
    cookieKey,
    jwksPath: required('OPS_MCP_OAUTH_JWKS_PATH'),
    cimdClientIds,
    policyPath: required('OPS_MCP_POLICY_PATH'),
    port: Number(env.PORT ?? 3000),
    prodDatabaseUrl,
    isolatedDatabaseUrl,
    restrictedTestDatabaseUrl,
    httpsProxyUrl,
  };
}

export async function verifyReader(db: QueryDatabase, expectedDatabase?: string) {
  const rows = await db.unsafe(
    "SELECT current_database() AS database, current_user AS role, current_setting('default_transaction_read_only') AS read_only",
  );
  if (rows[0]?.role !== 'teamclu_mcp_reader' || rows[0]?.read_only !== 'on' ||
      (expectedDatabase && rows[0]?.database !== expectedDatabase)) {
    throw new Error('MCP database must use the dedicated read-only role');
  }
}

export function createHandler(config: ResourceConfig & { policyPath: string }, dependencies: HandlerDependencies) {
  const load = dependencies.loadPolicy ?? (() => loadPolicy(config.policyPath));
  const databases = dependencies.databases;
  const oauth = dependencies.oauth;
  const verify = dependencies.verify ?? dependencies.oauth.verify;
  const audit = dependencies.audit ?? ((record) => console.info(JSON.stringify(record)));
  return async (req: IncomingMessage, res: ServerResponse) => {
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
        const message = error instanceof Error ? error.message : 'internal_error';
        audit({ requestId, corpId: identity.corpId, userId: identity.userId,
          tool: auditTool, environment: typeof environment === 'string' && Object.hasOwn(databases, environment) ? environment : 'invalid', result: message === 'forbidden' ? 'denied' : 'error',
          durationMs: Date.now() - started });
        return { isError: true, content: [{ type: 'text', text: ['forbidden', 'invalid_arguments', 'environment_unavailable'].includes(message) ? message : 'internal_error' }] };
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
  const databases: Databases = {};
  const dbOptions = { max: 2, idle_timeout: 5 };
  if (config.prodDatabaseUrl) {
    databases.prod = postgres(config.prodDatabaseUrl, { ...dbOptions, ssl: false });
    await verifyReader(databases.prod, 'teamclu_platform');
  } else if (config.isolatedDatabaseUrl) {
    databases.isolated = postgres(config.isolatedDatabaseUrl, dbOptions);
    await verifyReader(databases.isolated, 'teamclu_test');
    if (config.restrictedTestDatabaseUrl) {
      databases.restricted_test = postgres(config.restrictedTestDatabaseUrl, dbOptions);
      await verifyReader(databases.restricted_test, 'teamclu_mcp_restricted_test');
    }
  }
  const jwks: OAuthConfig['jwks'] = JSON.parse(await readFile(config.jwksPath, 'utf8'));
  const load = () => loadPolicy(config.policyPath);
  await load();
  const outbound = config.httpsProxyUrl && createOutbound(config.httpsProxyUrl, config.cimdClientIds);
  const oauth = createOAuth({ ...config, jwks }, {
    loadPolicy: load,
    ...(outbound ? { wecom: createWeCom(config, outbound.wecomFetch), cimdFetch: outbound.cimdFetch } : {}),
  });
  http.createServer(createHandler(config, { databases, oauth, loadPolicy: load })).listen(config.port);
}
