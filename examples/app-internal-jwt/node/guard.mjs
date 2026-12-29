/** Reference only: mount before every internal handler, including all methods.
 * Supply trusted deployment configuration, never request-selected keys/issuers.
 * Kong owns exact method/path authorization; this guard authenticates the caller.
 */
export function createInternalGuard({ issuer, targetAppId, jwks }, { createLocalJWKSet, jwtVerify }) {
  if (!issuer || !targetAppId ||
      !Array.isArray(jwks?.keys) || !jwks.keys.length ||
      jwks.keys.some(key => key.kty !== 'RSA' || key.alg !== 'RS256' || key.use !== 'sig' ||
        !key.kid || !key.n || !key.e || ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'].some(name => name in key))) {
    throw new Error('Invalid internal JWT configuration');
  }
  const resolveKey = createLocalJWKSet(jwks);
  return async function verifyInternalCaller(headers, currentDate = new Date()) {
    try {
      const token = headers.get('X-TeamClu-Origin-Token');
      if (!token || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw new Error();
      const { payload } = await jwtVerify(token, resolveKey, {
        algorithms: ['RS256'], issuer, audience: targetAppId, currentDate,
        requiredClaims: ['iss', 'aud', 'iat', 'exp', 'jti', 'consumername'],
      });
      const now = Math.floor(currentDate.getTime() / 1000);
      if (payload.aud !== targetAppId || !Number.isInteger(payload.iat) || !Number.isInteger(payload.exp) ||
          payload.iat > now + 1 || payload.exp <= payload.iat || payload.exp - payload.iat > 60 ||
          typeof payload.jti !== 'string' || !payload.jti ||
          typeof payload.consumername !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(payload.consumername)) throw new Error();
      return { callerAppId: payload.consumername, targetAppId };
    } catch {
      // Do not leak credentials, key metadata or JOSE parser errors to responses.
      throw new Error('Unauthorized internal caller');
    }
  };
}
