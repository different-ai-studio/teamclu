import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { challenge, resourceMetadata, type ResourceConfig } from './auth.js';
import { createOAuth, type OAuthConfig } from './oauth.js';
import { codexMetadataProxy, createCimdFetch } from './cimd.js';
import { loadPolicy, type OpsIdentity, type OpsPolicy } from './policy.js';
import { createToolRouter } from './tools.js';
import { createKubernetesRead } from './kubernetes-read.js';
import { createWorkloadImageTool } from './workload-image.js';
import { createSlsTool, isSlsService } from './sls.js';
import { connectToStudio, studioFailureAudit } from './studio.js';

const prodMcpResource = 'https://ops-mcp.teamclu.cn/mcp';
const devMcpResource = 'https://ops-mcp.dev.teamclu.cn/mcp';
const devPlatformHost = 'pgm-bp1611o8377gf3x6.rwlb.rds.aliyuncs.com';

const prodPlatformHost = 'pgm-bp1n4sjje3fnz86a.rwlb.rds.aliyuncs.com';

function databaseRole(
  resource: string,
  key: 'OPS_MCP_OAUTH_DATABASE_URL' | 'OPS_MCP_READ_DATABASE_URL',
  value: string | undefined,
) {
  const stage = resource === devMcpResource ? 'dev' : resource === prodMcpResource ? 'prod' : undefined;
  const suffix = key === 'OPS_MCP_READ_DATABASE_URL' ? '_reader' : '';
  if (value === undefined) {
    if (stage === 'prod') throw new Error(`missing ${key}`);
    return undefined;
  }

  // The unified logins have the same names in both environments. Pin the endpoint independently.
  const legacy = `teamclu_${stage}_ops_mcp${suffix}`;
  const db = URL.parse(value);
  if (!stage || !db || db.href !== value || !['postgresql:', 'postgres:'].includes(db.protocol) ||
      db.hostname !== (stage === 'dev' ? devPlatformHost : prodPlatformHost) ||
      (db.port && db.port !== '5432') || db.pathname !== '/teamclu_platform' ||
      (db.search && db.search !== '?sslmode=disable') || value.includes('#') ||
      (db.username !== legacy && db.username !== `teamclu_ops_mcp${suffix}`)) {
    throw new Error(`invalid ${key}`);
  }
  return db.username;
}

const prodSlsProject = 'teamclu-prod-logs-1664167993086068';
const studioServiceHostname = /^[a-z0-9-]+\.[a-z0-9-]+\.svc\.cluster\.local$/;

type OAuthHandler = ReturnType<typeof createOAuth>;
type VerifyAccess = (header?: string) => Promise<OpsIdentity>;
type HandlerDependencies = {
  tools: ReturnType<typeof createToolRouter>;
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
  const cimdProxy = required('OPS_MCP_CIMD_PROXY');
  if (cimdProxy !== codexMetadataProxy) throw new Error('OPS_MCP_CIMD_PROXY must be the private metadata proxy');
  const isDev = resource.href === devMcpResource;
  const namespace = isDev ? 'teamclu-dev' : 'teamclu-prod';
  const studio = URL.parse(required('OPS_MCP_STUDIO_URL'));
  if (!studio || studio.protocol !== 'http:' || !studioServiceHostname.test(studio.hostname) ||
      studio.href !== `${studio.origin}/api/mcp`) {
    throw new Error('OPS_MCP_STUDIO_URL must be a private Studio MCP Service endpoint');
  }
  if (isDev && studio.hostname.split('.')[1] !== namespace) {
    throw new Error('OPS_MCP_STUDIO_URL must target the teamclu-dev namespace');
  }
  const oauthDatabaseUrl = env.OPS_MCP_OAUTH_DATABASE_URL;
  const oauthDatabaseRole = databaseRole(resource.href, 'OPS_MCP_OAUTH_DATABASE_URL', oauthDatabaseUrl);
  const readDatabaseUrl = env.OPS_MCP_READ_DATABASE_URL;
  const readDatabaseRole = databaseRole(resource.href, 'OPS_MCP_READ_DATABASE_URL', readDatabaseUrl);
  const slsEnabled = env.OPS_MCP_SLS_ENABLED ?? 'false';
  if (slsEnabled !== 'true' && slsEnabled !== 'false') throw new Error('invalid OPS_MCP_SLS_ENABLED');
  const workloadImages = env.OPS_MCP_WORKLOAD_IMAGES_ENABLED ?? 'false';
  if (workloadImages !== 'true' && workloadImages !== 'false') {
    throw new Error('invalid OPS_MCP_WORKLOAD_IMAGES_ENABLED');
  }
  if (workloadImages === 'true' && !isDev && resource.href !== prodMcpResource) {
    throw new Error('workload image verification requires a Hangzhou Dev or Prod resource');
  }
  let sls: { project: string; namespace: typeof namespace } | undefined;
  if (slsEnabled === 'true') {
    const project = env.OPS_MCP_SLS_PROJECT ?? (isDev ? '' : prodSlsProject);
    if (/^(teamclu-(?:dev|prod))-logs-\d+$/.exec(project)?.[1] !== namespace) {
      throw new Error('OPS_MCP_SLS_PROJECT must identify the SLS project for the resource environment');
    }
    sls = { project, namespace };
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
    cimdProxy,
    oauthDatabaseUrl,
    oauthDatabaseRole,
    readDatabaseUrl,
    readDatabaseRole,
    policyPath: required('OPS_MCP_POLICY_PATH'),
    port: Number(env.PORT ?? 3000),
    studioUrl: studio,
    sls,
    workloadImages: workloadImages === 'true' ? (isDev ? 'dev' as const : 'prod' as const) : undefined,
  };
}

export function createHandler(config: ResourceConfig & { policyPath: string }, dependencies: HandlerDependencies) {
  const load = dependencies.loadPolicy ?? (() => loadPolicy(config.policyPath));
  const tools = dependencies.tools;
  const environment = config.resource === devMcpResource ? 'dev' : 'prod';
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
      try {
        const policy = await load();
        let studioUnavailable = false;
        let failure: unknown;
        const visible = await tools.list(identity, policy, (error) => {
          studioUnavailable = true;
          failure = error;
        });
        audit({ requestId, corpId: identity.corpId, userId: identity.userId,
          tool: 'tools/list', environment, result: studioUnavailable ? 'partial' : visible.length ? 'allowed' : 'denied',
          count: visible.length, durationMs: Date.now() - started, ...studioFailureAudit(failure) });
        return { tools: visible };
      } catch {
        audit({ requestId, corpId: identity.corpId, userId: identity.userId,
          tool: 'tools/list', environment, result: 'error',
          durationMs: Date.now() - started });
        throw new Error('internal_error');
      }
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name;
      const args = request.params.arguments ?? {};
      let route: { tool: string; backend: 'local' | 'studio' | 'sls' | 'unknown' } = {
        tool: 'unknown_tool', backend: 'unknown',
      };
      const log = (result: string, error?: unknown, data?: CallToolResult['structuredContent']) => {
        const sls = route.backend === 'sls';
        audit({ requestId, corpId: identity.corpId, userId: identity.userId,
          ...route, environment, result, durationMs: Date.now() - started, ...studioFailureAudit(error),
          ...(sls && isSlsService(args.service) ? { service: args.service } : {}),
          ...(sls && Array.isArray(data?.logs) ? { count: data.logs.length } : {}),
        });
      };
      try {
        const { result } = await tools.call(identity, name, args, load, (matched) => { route = matched; });
        const status = result.isError ? 'error' : route.backend === 'sls' && result.structuredContent?.complete === false ? 'partial' : 'allowed';
        log(status, undefined, result.structuredContent);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'internal_error';
        log(message === 'forbidden' ? 'denied' : 'error', error);
        return { isError: true, content: [{ type: 'text',
          text: ['forbidden', 'invalid_arguments'].includes(message) || (route.backend === 'sls' && message === 'sls_busy')
            ? message : 'internal_error' }] };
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
  const sls = config.sls
    ? createSlsTool((await import('./sls-client.js')).createSlsQuery(config.sls.project), Date.now, config.sls.namespace)
    : undefined;
  const workloadImage = config.workloadImages
    ? createWorkloadImageTool(createKubernetesRead(), config.workloadImages)
    : undefined;
  const business = config.readDatabaseUrl && config.readDatabaseRole
    ? (await import('./postgres-business-read.js')).createPostgresBusinessRead(config.readDatabaseUrl, config.readDatabaseRole)
    : undefined;
  await business?.checkReady();
  const tools = createToolRouter(connectToStudio(config.studioUrl), sls, workloadImage, business?.tool);
  const jwks: OAuthConfig['jwks'] = JSON.parse(await readFile(config.jwksPath, 'utf8'));
  const load = () => loadPolicy(config.policyPath);
  await load();
  const { fetchMetadata } = createCimdFetch(config.cimdProxy, config.cimdClientIds);
  const oauthState = config.oauthDatabaseUrl
    ? (await import('./postgres-oauth-state.js')).createPostgresOAuthState(config.oauthDatabaseUrl, config.oauthDatabaseRole)
    : undefined;
  await oauthState?.checkReady();
  const oauth = createOAuth({ ...config, jwks }, { loadPolicy: load, fetchMetadata, state: oauthState });
  http.createServer(createHandler(config, { tools, oauth, loadPolicy: load })).listen(config.port);
}
