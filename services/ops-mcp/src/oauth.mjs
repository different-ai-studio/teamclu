import { randomBytes } from 'node:crypto';
import { Provider, errors } from 'oidc-provider';
import { createWeCom } from './wecom.mjs';
import { createOAuthState } from './oauth-state.mjs';

const scope = 'ops:read';
const interactionPath = '/oauth/wecom';

export function wecomIdentity(corpId, userId) {
  return { corpId, userId, subject: `wecom:${corpId}:${userId}` };
}

export function createOAuth(config, { loadPolicy, wecom = createWeCom(config) }) {
  const states = new Map();
  const clientIds = new Set(config.cimdClientIds);
  const provider = new Provider(config.issuer, {
    adapter: createOAuthState(),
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
    ttl: { AccessToken: 600, AuthorizationCode: 60, Interaction: 300, Session: 600, Grant: 600 },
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

  async function enrollment(userId) {
    const identity = wecomIdentity(config.corpId, userId);
    const policy = await loadPolicy();
    const member = policy.members.find((entry) => entry.corpId === identity.corpId &&
      entry.userId === identity.userId && entry.subject === identity.subject);
    if (!member || member.disabled || !Number.isSafeInteger(member.authEpoch) || member.authEpoch < 1 ||
        !Array.isArray(member.roles) ||
        !member.roles.some((role) => role === 'maintainer' || role === 'prod_ops')) return undefined;
    return { ...identity, authEpoch: member.authEpoch };
  }

  async function enrolledAccount(accountId) {
    const prefix = `wecom:${config.corpId}:`;
    if (typeof accountId !== 'string' || !accountId.startsWith(prefix)) return undefined;
    const parts = /^([a-zA-Z0-9_.@-]{1,128}):([1-9][0-9]*)$/.exec(accountId.slice(prefix.length));
    if (!parts) return undefined;
    const identity = await enrollment(parts[1]);
    return identity && String(identity.authEpoch) === parts[2] ? identity : undefined;
  }

  async function interact(req, res, url) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const details = await provider.interactionDetails(req, res);
    if (details.prompt.name === 'consent') {
      if (!await enrolledAccount(details.session?.accountId)) {
        return provider.interactionFinished(req, res, { error: 'access_denied' });
      }
      const grant = details.grantId ? await provider.Grant.find(details.grantId) : new provider.Grant({
        accountId: details.session.accountId, clientId: details.params.client_id,
      });
      const scopes = details.prompt.details.missingOIDCScope ?? [];
      if (scopes.length) grant.addOIDCScope(scopes.join(' '));
      for (const [resource, resourceScopes] of Object.entries(
        details.prompt.details.missingResourceScopes ?? {},
      )) {
        if (resource !== config.resource || resourceScopes.some((value) => value !== scope)) {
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
      const now = Date.now();
      for (const [key, value] of states) if (value.expires <= now) states.delete(key);
      if (states.size >= 256) { res.writeHead(503).end(); return; }
      const state = randomBytes(32).toString('base64url');
      states.set(state, { uid: details.uid, expires: now + 300_000 });
      res.writeHead(303, { Location: wecom.loginUrl(state) }).end();
      return;
    }
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    const entry = states.get(state);
    if (!entry || entry.expires <= Date.now() || entry.uid !== details.uid ||
        url.searchParams.getAll('state').length !== 1 ||
        url.searchParams.getAll('code').length !== 1 ||
        !code || Buffer.byteLength(code) > 512) {
      res.writeHead(400).end('Invalid WeCom callback');
      return;
    }
    states.delete(state);
    const userId = await wecom.identify(code);
    const identity = await enrollment(userId);
    if (!identity) {
      return provider.interactionFinished(req, res, { error: 'access_denied' });
    }
    return provider.interactionFinished(req, res, { login: { accountId: `${identity.subject}:${identity.authEpoch}`, remember: false } });
  }

  return {
    async handler(req, res, url) {
      if (url.pathname !== interactionPath) return providerHandler(req, res);
      if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }).end(); return; }
      try {
        await interact(req, res, url);
      } catch {
        if (!res.headersSent) res.writeHead(400).end('WeCom sign-in could not be completed');
      }
    },
    async verify(header) {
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
