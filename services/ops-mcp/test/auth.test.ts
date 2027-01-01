import { createToolRouter } from '../src/tools.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createHandler } from '../src/server.js';
import { createOAuth, wecomIdentity } from '../src/oauth.js';
import { createWeCom } from '../src/wecom.js';
import type { OAuthState } from '../src/oauth-state.js';
import type { OpsPolicy } from '../src/policy.js';

interface AccessTokenResponse {
  access_token: string;
  expires_in: number;
  scope: string;
  refresh_token?: string;
}

interface ListedTools {
  result: { tools: Array<{ name: string }> };
}

const issuer = 'https://mcp.example.test';
const config = {
  issuer, policyPath: '/unused', resource: `${issuer}/mcp`, corpId: 'wwcorp', wecomAgentId: '1000006',
  cookieKey: 'x'.repeat(64), cimdClientIds: [], wecomSecret: 'fixture-secret',
  jwks: { keys: [{ ...generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ format: 'jwk' }), kid: 'test' }] },
};
const identity = wecomIdentity(config.corpId, 'alice');

test('WeCom uses the internal app and only accepts a corporate member ID', async () => {
  let accessCalls = 0;
  const wecom = createWeCom(config, async (url, options) => {
    assert.ok(url instanceof URL);
    assert.equal(url.hostname, 'qyapi.weixin.qq.com');
    assert.equal(options?.redirect, 'error');
    let body;
    if (url.pathname === '/cgi-bin/gettoken') {
      accessCalls++;
      assert.equal(url.searchParams.get('corpid'), 'wwcorp');
      body = { errcode: 0, access_token: 'app-token', expires_in: 7200 };
    } else {
      assert.equal(url.pathname, '/cgi-bin/auth/getuserinfo');
      assert.equal(url.searchParams.get('access_token'), 'app-token');
      body = url.searchParams.get('code') === 'member'
        ? { errcode: 0, userid: 'alice' } : { errcode: 0, openid: 'visitor' };
    }
    return Response.json(body);
  });
  const login = new URL(wecom.loginUrl('state'));
  assert.equal(login.searchParams.get('redirect_uri'), `${issuer}/oauth/wecom`);
  assert.equal(login.searchParams.get('agentid'), '1000006');
  assert.equal(await wecom.identify('member'), 'alice');
  await assert.rejects(wecom.identify('visitor'), /member_required/);
  assert.equal(accessCalls, 1);
});

const databaseUrl = process.env.OPS_MCP_TEST_OAUTH_DATABASE_URL;

test(`authorization code and PKCE flow with ${databaseUrl ? 'PostgreSQL' : 'in-memory'} OAuth state`, async (t) => {
  let members: OpsPolicy['members'] = [{ ...identity, authEpoch: 1, roles: ['maintainer'] }];
  const loadPolicy = async () => ({ members });
  const redirectUri = 'http://127.0.0.1:54321/callback';
  const clientId = 'https://chatgpt.com/oauth/codex/client.json';
  const oauthConfig = { ...config, cimdClientIds: [clientId] };
  const localFetch = fetch;
  let metadataFetches = 0;
  const unexpectedMetadataRequests: string[] = [];
  t.mock.method(globalThis, 'fetch', (url: Parameters<typeof fetch>[0], opts?: RequestInit) => {
    if (String(url) !== clientId) {
      if (new URL(String(url)).hostname !== '127.0.0.1') {
        unexpectedMetadataRequests.push(String(url));
        throw new Error('unexpected metadata request');
      }
      return localFetch(url, opts);
    }
    metadataFetches++;
    assert.equal(opts?.redirect, 'manual');
    return Promise.resolve(Response.json({
      client_id: clientId, application_type: 'native', token_endpoint_auth_method: 'none',
      redirect_uris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    }));
  });
  const wecomCode = 'a'.repeat(512);
  const dependencies = {
    loadPolicy,
    wecom: {
      loginUrl: (state: string) => `https://wecom.example.test/login?state=${state}`,
      identify: async (code: string) => {
        assert.equal(code, wecomCode);
        return 'alice';
      },
    },
  };
  const openPostgresState = databaseUrl ? (await import('../src/postgres-oauth-state.js')).createPostgresOAuthState : undefined;
  let state = openPostgresState && databaseUrl ? openPostgresState(databaseUrl) : undefined;
  t.after(() => state?.close());
  await state?.checkReady();
  const makeHandler = (oauthState?: OAuthState) => createHandler(config, {
    oauth: createOAuth(oauthConfig, { ...dependencies, state: oauthState }),
    loadPolicy, tools: createToolRouter(async (use) => use({
      listTools: async () => [{ name: 'list_tables', inputSchema: { type: 'object' } }],
      callTool: async () => ({ content: [] }),
    })), audit: () => {},
  });
  let handler = makeHandler(state);
  const server = http.createServer((req, res) => handler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const cookieJar = new Map<string, string>();
  async function request(target: string, opts: RequestInit & { headers?: Record<string, string> } = {}) {
    const url = new URL(target, issuer);
    const response = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
      ...opts, redirect: 'manual',
      headers: {
        'x-forwarded-proto': 'https', 'x-forwarded-host': new URL(issuer).host,
        cookie: [...cookieJar].map(([name, value]) => `${name}=${value}`).join('; '),
        ...opts.headers,
      },
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const at = pair.indexOf('=');
      cookieJar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  }

  const metadata = await (await request('/.well-known/oauth-authorization-server')).json() as {
    issuer: string; client_id_metadata_document_supported: boolean; code_challenge_methods_supported: string[];
  };
  assert.equal(metadata.issuer, issuer);
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  const resource = await (await request('/.well-known/oauth-protected-resource/mcp')).json() as { resource: string };
  assert.equal(resource.resource, config.resource);

  const verifier = 'a'.repeat(43);
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
    scope: 'ops:read', state: 'codex-state', resource: config.resource,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  const follow = (response: Response) => {
    const location = response.headers.get('location');
    assert.ok(location, `no redirect, HTTP ${response.status}`);
    return request(location);
  };
  function redirectUrl(response: Response) {
    const location = response.headers.get('location');
    assert.ok(location, `expected redirect, HTTP ${response.status}`);
    return new URL(location, issuer);
  }
  async function authorize(registeredId = clientId, callbackUri = redirectUri, scanDelayMs = 0) {
    cookieJar.clear();
    const requestParams = new URLSearchParams(params);
    requestParams.set('client_id', registeredId);
    requestParams.set('redirect_uri', callbackUri);
    const start = await request(`/auth?${requestParams}`);
    assert.ok(start.headers.getSetCookie().some((cookie) => /\.sig=.*;.*Secure/i.test(cookie)));
    const wecom = await follow(start);
    const state = redirectUrl(wecom).searchParams.get('state');
    const callback = `/oauth/wecom?code=${wecomCode}&state=${state}`;
    assert.equal((await request(`/oauth/wecom?code=${wecomCode}a&state=${state}`)).status, 400);
    assert.equal((await request('/oauth/wecom?code=wecom-fixture-code&state=wrong')).status, 400);
    assert.equal((await request(callback, { headers: { cookie: '' } })).status, 400);
    if (scanDelayMs) t.mock.timers.tick(scanDelayMs);
    const authenticated = await request(callback);
    if (!authenticated.headers.has('location')) {
      assert.fail(`WeCom callback failed (HTTP ${authenticated.status}): ${await authenticated.text()}`);
    }
    assert.equal((await request(callback)).status, 400);
    const consent = await follow(authenticated);
    const granted = await follow(consent);
    const finish = await follow(granted);
    const clientReturn = redirectUrl(finish);
    assert.equal(clientReturn.origin, new URL(callbackUri).origin);
    assert.equal(clientReturn.pathname, new URL(callbackUri).pathname);
    assert.equal(clientReturn.searchParams.get('state'), 'codex-state');
    assert.equal(clientReturn.searchParams.get('iss'), issuer);
    const code = clientReturn.searchParams.get('code');
    assert.ok(code);
    return {
      grant_type: 'authorization_code', client_id: registeredId, redirect_uri: callbackUri,
      code, code_verifier: verifier,
      resource: config.resource,
    };
  }
  const wrongResource = await request(`/auth?${new URLSearchParams({
    ...Object.fromEntries(params), resource: `${issuer}/other`,
  })}`);
  assert.equal(redirectUrl(wrongResource).searchParams.get('error'), 'invalid_target');
  t.mock.timers.enable({ apis: ['Date'] });
  const tokenParams = await authorize(clientId, redirectUri, 10 * 60 * 1000);
  assert.equal(metadataFetches, 1);
  const form = (path: string, body: Record<string, string>) => request(path, {
    method: 'POST', body: new URLSearchParams(body),
  });
  assert.equal((await form('/token', { ...tokenParams, code_verifier: 'b'.repeat(43) })).status, 400);
  const tokenResult = await form('/token', tokenParams);
  const tokens = await tokenResult.json() as AccessTokenResponse;
  assert.equal(tokenResult.status, 200, JSON.stringify(tokens));
  assert.equal(tokens.scope, 'ops:read');
  assert.equal(tokens.expires_in, 30 * 24 * 60 * 60);
  assert.equal(tokens.refresh_token, undefined);
  const token = tokens.access_token;
  assert.ok(token);
  const list = (bearer: string) => request('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const listed = await list(token);
  assert.equal(listed.status, 200);
  const tools = (await listed.json() as ListedTools).result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), ['get_service_health']);
  members = [{ ...identity, authEpoch: 1, roles: ['prod_ops'] }];
  const operators = (await (await list(token)).json() as ListedTools).result.tools;
  assert.deepEqual(operators.map((tool) => tool.name), ['get_service_health', 'list_tables']);
  assert.equal((await list('product-token-that-is-not-minted-here')).status, 401);
  for (const [registeredId, callbackUri] of [
    ['https://cursor.com/oauth/mcp-client.json', 'https://www.cursor.com/agents/mcp/oauth/callback'],
    ['https://cursor.com/oauth/mcp-client.json', 'https://www.cursor.com/bot/mcp/oauth/callback'],
    ['https://cursor.com/oauth/mcp-client.json', 'http://localhost:8787/callback'],
    ['https://grok.com/oauth/mcp-client.json', 'https://grok.com/connectors-oauth-exchange-code/'],
    ['https://antigravity.google/oauth/client-metadata.json', 'https://antigravity.google/oauth-callback'],
    ['teamclu-claude-code', 'http://localhost:8788/callback'],
    ['teamclu-claude-code', 'http://127.0.0.1:8788/callback'],
  ]) {
    const registeredToken = await form('/token', await authorize(registeredId, callbackUri));
    assert.equal(registeredToken.status, 200);
    const credentials = await registeredToken.json() as AccessTokenResponse;
    assert.equal(credentials.scope, 'ops:read');
    assert.equal(credentials.refresh_token, undefined);
    const result = await list(credentials.access_token);
    assert.equal(result.status, 200);
    assert.deepEqual((await result.json() as ListedTools).result.tools.map(({ name }) => name),
      ['get_service_health', 'list_tables']);
  }
  assert.equal(metadataFetches, 1);
  for (const [id, redirect] of [
    ['https://cursor.com/oauth/mcp-client.json', 'https://www.cursor.com/agents/mcp/oauth/unregistered'],
    ['https://grok.com/oauth/mcp-client.json', 'https://unknown.example.test/callback'],
    ['https://antigravity.google/oauth/client-metadata.json', 'https://antigravity.google/other'],
    ['teamclu-claude-code', 'http://localhost:8788/other'],
    ['https://unknown.example.test/client.json', 'https://unknown.example.test/callback'],
  ]) {
    const rejected = await request(`/auth?${new URLSearchParams({
      ...Object.fromEntries(params), client_id: id, redirect_uri: redirect,
    })}`);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.headers.get('location'), null);
  }
  assert.deepEqual(unexpectedMetadataRequests, []);
  members = [{ ...identity, authEpoch: 2, disabled: true, roles: [] }];
  assert.equal((await list(token)).status, 401);
  members = [{ ...identity, authEpoch: 2, roles: ['maintainer'] }];
  assert.equal((await list(token)).status, 401);
  const stale = await request(`/auth?${params}`);
  assert.notEqual(new URL(stale.headers.get('location') ?? '/', issuer).searchParams.has('code'), true);

  const revocable = await (await form('/token', await authorize())).json() as AccessTokenResponse;
  assert.equal((await list(revocable.access_token)).status, 200);
  assert.equal((await form('/token/revocation', { client_id: clientId, token: revocable.access_token })).status, 200);
  assert.equal((await list(revocable.access_token)).status, 401);

  const pending = await authorize();
  members = [{ ...identity, authEpoch: 3, roles: ['maintainer'] }];
  assert.equal((await form('/token', pending)).status, 400);

  const duplicate = await authorize();
  const exchanges = await Promise.all([form('/token', duplicate), form('/token', duplicate)]);
  assert.deepEqual(exchanges.map((response) => response.status).sort(), [200, 400]);
  const expiring = await (await form('/token', await authorize())).json() as AccessTokenResponse;
  assert.equal((await list(expiring.access_token)).status, 200);
  if (state && openPostgresState && databaseUrl) {
    const { default: postgres } = await import('postgres');
    const inspector = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    try {
      const tokenHash = createHash('sha256').update(expiring.access_token).digest('hex');
      const [stored] = await inspector<{ raw_token_absent: boolean }[]>`
        select coalesce(payload ->> 'jti' = id_hash, true) as raw_token_absent
        from ops_mcp.oauth_records where model = 'AccessToken' and id_hash = ${tokenHash}
      `;
      assert.equal(stored?.raw_token_absent, true);
    } finally {
      await inspector.end();
    }
    await state.close();
    state = openPostgresState(databaseUrl);
    await state.checkReady();
    handler = makeHandler(state);
    assert.equal((await list(expiring.access_token)).status, 200);
    assert.equal((await list(revocable.access_token)).status, 401);
  } else {
    await assert.rejects(createOAuth(oauthConfig, dependencies).verify(`Bearer ${expiring.access_token}`), /invalid_bearer/);
  }
  t.mock.timers.tick(29 * 24 * 60 * 60 * 1000);
  assert.equal((await list(expiring.access_token)).status, 200);
  t.mock.timers.tick((24 * 60 * 60 + 1) * 1000);
  assert.equal((await list(expiring.access_token)).status, 401);
});
