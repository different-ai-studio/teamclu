import { randomBytes } from 'node:crypto';
import { Provider, errors, type Configuration } from 'oidc-provider';
import { createWeCom, type WeComConfig } from './wecom.js';
import { createMemoryOAuthState, wecomLoginTtlSeconds, type OAuthState } from './oauth-state.js';

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OpsIdentity, OpsPolicy } from './policy.js';
import type { ResourceConfig } from './auth.js';

export interface OAuthConfig extends ResourceConfig, WeComConfig {
  cookieKey: string;
  cimdClientIds: string[];
  jwks: NonNullable<Configuration['jwks']>;
}

interface OAuthDependencies {
  loadPolicy(): Promise<OpsPolicy>;
  wecom?: ReturnType<typeof createWeCom>;
  fetchMetadata?: typeof fetch;
  state?: OAuthState;
}

const scope = 'ops:read';
const interactionPath = '/oauth/wecom';

// Register the published callback URLs locally. Only Codex uses a metadata fetch.
// Native loopback callbacks allow a variable port per RFC 8252.
const registeredClients: NonNullable<Configuration['clients']> = [
  {
    client_id: 'https://cursor.com/oauth/mcp-client.json',
    client_name: 'Cursor and Grok Bot',
    redirect_uris: [
      'https://www.cursor.com/agents/mcp/oauth/callback',
      'https://www.cursor.com/bot/mcp/oauth/callback',
      'https://grok.com/connectors-oauth-exchange-code/',
      'http://localhost:8787/callback',
      'http://127.0.0.1:8787/callback',
    ],
  },
  {
    client_id: 'https://grok.com/oauth/mcp-client.json',
    client_name: 'Grok',
    redirect_uris: [
      'https://grok.com/connectors-oauth-exchange-code/',
      'https://console.x.ai/connectors-oauth-exchange-code/',
      'http://localhost:8787/callback',
      'http://127.0.0.1:8787/callback',
    ],
  },
  {
    client_id: 'https://antigravity.google/oauth/client-metadata.json',
    client_name: 'Antigravity',
    redirect_uris: ['https://antigravity.google/oauth-callback'],
  },
  {
    client_id: 'teamclu-claude-code',
    client_name: 'Claude Code',
    redirect_uris: ['http://localhost:8788/callback', 'http://127.0.0.1:8788/callback'],
  },
].map((client) => ({
  ...client,
  application_type: 'native',
  grant_types: ['authorization_code'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
}));

export function wecomIdentity(corpId: string, userId: string): Omit<OpsIdentity, 'authEpoch'> {
  return { corpId, userId, subject: `wecom:${corpId}:${userId}` };
}

export function createOAuth(config: OAuthConfig, {
  loadPolicy, wecom = createWeCom(config), fetchMetadata, state: store = createMemoryOAuthState(),
}: OAuthDependencies) {
  const clientIds = new Set(config.cimdClientIds);
  const provider = new Provider(config.issuer, {
    ...(fetchMetadata ? { fetch: fetchMetadata } : {}),
    adapter: store.adapter,
    clients: registeredClients,
    jwks: config.jwks,
    cookies: {
      keys: [config.cookieKey],
      short: { secure: true, httpOnly: true, sameSite: 'lax' },
      long: { secure: true, httpOnly: true, sameSite: 'lax' },
    },
    renderError(ctx) {
      ctx.set('Cache-Control', 'no-store');
      ctx.set('Referrer-Policy', 'no-referrer');
      ctx.body = 'OAuth authorization could not be completed';
    },
    pkce: { required: () => true },
    scopes: ['openid', scope],
    responseTypes: ['code'],
    clientAuthMethods: ['none'],
    ttl: { AccessToken: 30 * 24 * 60 * 60, AuthorizationCode: 60, Interaction: wecomLoginTtlSeconds, Session: 600, Grant: 600 },
    // MCP calls outlive the interactive login session and recheck membership on every request.
    expiresWithSession: () => false,
    issueRefreshToken: () => false,
    interactions: { url: () => interactionPath },
    features: {
      devInteractions: { enabled: false },
      revocation: { enabled: true, allowedPolicy: (_ctx, client, token) => client.clientId === token.clientId },
      clientIdMetadataDocument: {
        enabled: clientIds.size > 0,
        ack: 'draft-03',
        allowFetch: (_ctx, clientId) => clientIds.has(clientId),
        allowClient: (_ctx, client) => clientIds.has(client.clientId),
      },
      resourceIndicators: {
        defaultResource: () => config.resource,
        useGrantedResource: () => true,
        getResourceServerInfo(_ctx, resource) {
          if (resource !== config.resource) throw new errors.InvalidTarget();
          return { scope, audience: config.resource, accessTokenFormat: 'opaque' };
        },
      },
    },
    async findAccount(_ctx, accountId) {
      const identity = await enrolledAccount(accountId);
      if (!identity) return undefined;
      return { accountId, claims: async () => ({ sub: accountId }) };
    },
  });
  // The trial listener sits behind the trusted HTTPS ingress.
  provider.proxy = true;
  const providerHandler = provider.callback();

  async function enrollment(userId: string) {
    const identity = wecomIdentity(config.corpId, userId);
    const policy = await loadPolicy();
    const member = policy.members.find((entry) => entry.corpId === identity.corpId &&
      entry.userId === identity.userId && entry.subject === identity.subject);
    if (!member || member.disabled || !Number.isSafeInteger(member.authEpoch) || member.authEpoch < 1 ||
        !Array.isArray(member.roles) ||
        !member.roles.some((role) => role === 'maintainer' || role === 'prod_ops')) return undefined;
    return { ...identity, authEpoch: member.authEpoch };
  }

  async function enrolledAccount(accountId: unknown) {
    const prefix = `wecom:${config.corpId}:`;
    if (typeof accountId !== 'string' || !accountId.startsWith(prefix)) return undefined;
    const parts = /^([a-zA-Z0-9_.@-]{1,128}):([1-9][0-9]*)$/.exec(accountId.slice(prefix.length));
    if (!parts) return undefined;
    const identity = await enrollment(parts[1]);
    return identity && String(identity.authEpoch) === parts[2] ? identity : undefined;
  }

  async function interact(req: IncomingMessage, res: ServerResponse, url: URL) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const details = await provider.interactionDetails(req, res);
    if (details.prompt.name === 'consent') {
      const accountId = details.session?.accountId;
      const clientId = details.params.client_id;
      if (typeof accountId !== 'string' || typeof clientId !== 'string' || !await enrolledAccount(accountId)) {
        return provider.interactionFinished(req, res, { error: 'access_denied' });
      }
      const grant = details.grantId ? await provider.Grant.find(details.grantId) : new provider.Grant({
        accountId, clientId,
      });
      if (!grant) return provider.interactionFinished(req, res, { error: 'access_denied' });
      const { missingOIDCScope, missingResourceScopes } = details.prompt.details;
      if (Array.isArray(missingOIDCScope) && missingOIDCScope.length) {
        grant.addOIDCScope(missingOIDCScope.join(' '));
      }
      for (const [resource, resourceScopes] of Object.entries(missingResourceScopes ?? {})) {
        if (resource !== config.resource || !Array.isArray(resourceScopes) ||
            resourceScopes.some((value) => value !== scope)) {
          return provider.interactionFinished(req, res, { error: 'invalid_scope' });
        }
        grant.addResourceScope(resource, resourceScopes.join(' '));
      }
      return provider.interactionFinished(req, res, { consent: { grantId: await grant.save() } });
    }
    if (details.prompt.name !== 'login') {
      return provider.interactionFinished(req, res, { error: 'access_denied' });
    }
    if (url.searchParams.size === 0) {
      const state = randomBytes(32).toString('base64url');
      if (!await store.issueWeComState(state, details.uid)) { res.writeHead(503).end(); return; }
      res.writeHead(303, { Location: wecom.loginUrl(state) }).end();
      return;
    }
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    if (!state || !/^[A-Za-z0-9_-]{43}$/.test(state) ||
        url.searchParams.getAll('state').length !== 1 ||
        url.searchParams.getAll('code').length !== 1 ||
        !code || Buffer.byteLength(code) > 512 || !await store.consumeWeComState(state, details.uid)) {
      res.writeHead(400).end('Invalid or expired WeCom callback. Start a new sign-in from your MCP client.');
      return;
    }
    const userId = await wecom.identify(code);
    const identity = await enrollment(userId);
    if (!identity) {
      return provider.interactionFinished(req, res, { error: 'access_denied' });
    }
    return provider.interactionFinished(req, res, { login: { accountId: `${identity.subject}:${identity.authEpoch}`, remember: false } });
  }

  return {
    async handler(req: IncomingMessage, res: ServerResponse, url: URL) {
      if (url.pathname !== interactionPath) return providerHandler(req, res);
      if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }).end(); return; }
      try {
        await interact(req, res, url);
      } catch (error) {
        if (res.headersSent) return;
        const message = error instanceof errors.SessionNotFound
          ? 'WeCom sign-in session is no longer available. Start a new sign-in from your MCP client.'
          : 'WeCom sign-in could not be completed';
        res.writeHead(400).end(message);
      }
    },
    async verify(header?: string) {
      const match = /^Bearer ([A-Za-z0-9_-]{20,256})$/i.exec(header ?? '');
      if (!match) throw new Error('invalid_bearer');
      const token = await provider.AccessToken.find(match[1]);
      if (!token || token.isExpired || token.isSenderConstrained() ||
          token.aud !== config.resource || !token.scopes.has(scope)) {
        throw new Error('invalid_bearer');
      }
      const identity = await enrolledAccount(token.accountId);
      if (!identity) throw new Error('inactive_member');
      return identity;
    },
  };
}
