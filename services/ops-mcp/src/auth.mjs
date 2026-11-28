import { createRemoteJWKSet, jwtVerify } from 'jose';

export class AuthError extends Error {
  constructor(message = 'unauthorized') {
    super(message);
    this.name = 'AuthError';
  }
}

export function resourceMetadata(config) {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: ['ops:read'],
    bearer_methods_supported: ['header'],
  };
}

export function challenge(config) {
  return `Bearer resource_metadata="${config.resource}/.well-known/oauth-protected-resource", scope="ops:read"`;
}

export function createTokenVerifier(config, verifyJwt = jwtVerify, keyset = createRemoteJWKSet(new URL(config.jwksUri)), fetchFn = fetch) {
  const jwks = keyset;
  return async (header) => {
    const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/.exec(header ?? '');
    if (!match) throw new AuthError();
    let payload;
    try {
      ({ payload } = await verifyJwt(match[1], jwks, {
        issuer: config.issuer,
        audience: config.resource,
        algorithms: ['RS256', 'ES256'],
        requiredClaims: ['sub', 'exp', 'iat', 'wecom'],
        maxTokenAge: '15m',
      }));
    } catch {
      throw new AuthError();
    }
    if (payload.aud !== config.resource || typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 256 ||
        typeof payload.wecom !== 'string' || !payload.wecom || payload.wecom.length > 128 ||
        typeof payload.scope !== 'string' ||
        !payload.scope.split(/\s+/).includes('ops:read')) {
      throw new AuthError();
    }
    if (config.introspectionUrl) {
      try {
        const response = await fetchFn(config.introspectionUrl, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(2500),
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Basic ${Buffer.from(`${config.introspectionClientId}:${config.introspectionClientSecret}`).toString('base64')}`,
          },
          body: new URLSearchParams({ token: match[1] }),
        });
        if (!response.ok) throw new Error('introspection unavailable');
        const status = await response.json();
        if (status.active !== true || status.aud !== config.resource) throw new Error('inactive token');
      } catch {
        throw new AuthError();
      }
    }
    return {
      corpId: config.corpId,
      userId: payload.wecom,
      subject: payload.sub,
      scopes: new Set(payload.scope.split(/\s+/)),
    };
  };
}
