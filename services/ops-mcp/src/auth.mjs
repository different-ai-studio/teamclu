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

export function createTokenVerifier(config, verifyJwt = jwtVerify) {
  const jwks = createRemoteJWKSet(new URL(config.jwksUri));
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
    if (typeof payload.sub !== 'string' || !payload.sub ||
        typeof payload.wecom !== 'string' || !payload.wecom ||
        typeof payload.scope !== 'string' ||
        !payload.scope.split(/\s+/).includes('ops:read')) {
      throw new AuthError();
    }
    return {
      corpId: config.corpId,
      userId: payload.wecom,
      subject: payload.sub,
      scopes: new Set(payload.scope.split(/\s+/)),
    };
  };
}
