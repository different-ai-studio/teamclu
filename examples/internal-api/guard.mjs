import {createPublicKey, createHash, verify} from 'node:crypto';

const issuer = 'teamclu-app-internal-kong';
const isUuid = value => typeof value === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const decode = s => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

function publicBinding(keyId, jwks) {
  const [jwk] = jwks.keys;
  if (!Array.isArray(jwks.keys) || jwks.keys.length !== 1 || jwk.alg !== 'RS256' ||
      jwk.kty !== 'RSA' || jwk.use !== 'sig' || jwk.kid !== keyId || 'd' in jwk) throw Error();
  const key = createPublicKey({key: jwk, format: 'jwk'});
  const {e, n} = key.export({format: 'jwk'});
  if (key.asymmetricKeyDetails.modulusLength < 2048 || e !== jwk.e || n !== jwk.n) throw Error();
  const thumbprint = createHash('sha256').update(JSON.stringify({e, kty: 'RSA', n})).digest('base64url');
  return {key, thumbprint};
}

function providerBindings(env, appId, appEnvironmentId, attemptId) {
  const scoped = env.TEAMCLU_INTERNAL_API_VERSION !== undefined ||
    appEnvironmentId !== undefined || attemptId !== undefined || env.TEAMCLU_INTERNAL_API_GATEWAYS !== undefined;
  const byKey = new Map(), byGateway = new Map();
  if (!scoped) {
    const kid = appId + '-v1';
    const binding = publicBinding(kid, JSON.parse(env.TEAMCLU_INTERNAL_API_JWKS));
    byKey.set(kid, binding);
    return {byKey, legacy: binding};
  }
  if (env.TEAMCLU_INTERNAL_API_VERSION !== '2' || !isUuid(appEnvironmentId) || !isUuid(attemptId)) throw Error();
  const gateways = JSON.parse(env.TEAMCLU_INTERNAL_API_GATEWAYS);
  const seen = new Set();
  for (const [gatewayEnvironmentId, entry] of Object.entries(gateways)) {
    if (!isUuid(gatewayEnvironmentId)) throw Error();
    if (entry.provider === undefined && entry.caller) continue;
    const {keyId, jwks, thumbprint} = entry.provider;
    if (typeof keyId !== 'string' || !keyId.startsWith('v2-') || !isUuid(keyId.slice(3)) || byKey.has(keyId)) throw Error();
    const binding = publicBinding(keyId, jwks);
    if (binding.thumbprint !== thumbprint || seen.has(thumbprint)) throw Error();
    seen.add(thumbprint);
    byKey.set(keyId, {...binding, gatewayEnvironmentId});
    byGateway.set(gatewayEnvironmentId, binding);
  }
  if (!byKey.size) throw Error();
  return {byKey, byGateway};
}

function verifyClaims(token, byKey) {
  if (typeof token !== 'string' || token.length > 8192 || !/^[-_\w]+\.[-_\w]+\.[-_\w]+$/.test(token)) throw Error();
  const [h, p, s] = token.split('.');
  const header = decode(h);
  const binding = byKey.get(header.kid);
  if (!binding || header.alg !== 'RS256' || header.crit !== undefined || header.b64 !== undefined ||
      !verify('RSA-SHA256', Buffer.from(h + '.' + p), binding.key, Buffer.from(s, 'base64url'))) throw Error();
  const claims = decode(p);
  const {iss, iat, exp, jti, nbf} = claims;
  const now = Math.floor(Date.now() / 1000);
  if (iss !== issuer || typeof jti !== 'string' || !jti.trim() ||
      !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || exp <= iat || exp - iat > 60 ||
      iat > now + 1 || exp <= now ||
      (nbf !== undefined && (!Number.isSafeInteger(nbf) || nbf > now))) throw Error();
  return {claims, binding};
}

// Call before routing, using the original Node IncomingMessage and trusted route constants.
export function createGuard(env = process.env) {
  const appId = env.TEAMCLU_INTERNAL_API_APP_ID, revision = env.TEAMCLU_INTERNAL_API_DEPLOY_REVISION;
  const appEnvironmentId = env.TEAMCLU_INTERNAL_API_APP_ENVIRONMENT_ID;
  const attemptId = env.TEAMCLU_INTERNAL_API_ATTEMPT_ID;
  let bindings;
  try {
    if (!isUuid(appId) || typeof revision !== 'string' || !revision.trim() || env.TEAMCLU_INTERNAL_API_ISSUER !== issuer) throw Error();
    bindings = providerBindings(env, appId, appEnvironmentId, attemptId);
  } catch {
    // JSON parser diagnostics can contain sibling caller credentials.
    throw Error('Invalid internal configuration');
  }
  const {byKey, byGateway, legacy} = bindings;
  return function guard(req, method, path) {
    const probe = req.method === 'GET' && req.url === '/internal/api/v1/teamclu-readiness';
    if (!probe && (req.url !== path || req.method !== method)) return {status: 404};
    try {
      const {claims, binding} = verifyClaims(req.headers['x-teamclu-origin-token'], byKey);
      const {aud, consumername, ver} = claims;
      if (legacy) {
        if ((ver !== undefined && ver !== 1) || aud !== appId || !isUuid(consumername)) throw Error();
        return probe ? {status: 404} : {callerAppId: consumername, targetAppId: appId};
      }
      const {callerAppId, callerAppEnvironmentId, callerReservationId,
        targetAppId, targetAppEnvironmentId, gatewayEnvironmentId} = claims;
      if (ver !== 2 || !isUuid(claims.jti) || aud !== appEnvironmentId || targetAppId !== appId ||
          targetAppEnvironmentId !== appEnvironmentId || gatewayEnvironmentId !== binding.gatewayEnvironmentId ||
          !isUuid(callerAppId) || !isUuid(callerAppEnvironmentId) || !isUuid(callerReservationId) ||
          (consumername !== undefined && consumername !== callerReservationId) ||
          claims.method !== req.method || claims.path !== req.url) throw Error();
      return probe ? {status: 404} : {callerAppId, callerAppEnvironmentId, callerReservationId,
        targetAppId, targetAppEnvironmentId, gatewayEnvironmentId};
    } catch {
      const nonce = req.headers['x-teamclu-readiness-nonce'];
      if (!probe || !isUuid(nonce)) return {status: 401};
      if (legacy) return {status: 401, body: {appId, revision, nonce, thumbprint: legacy.thumbprint}};
      // This header selects public probe metadata only. Authorization uses the signed gateway ID.
      const gatewayEnvironmentId = req.headers['x-teamclu-gateway-environment-id'];
      const binding = byGateway.get(gatewayEnvironmentId);
      if (!binding) return {status: 401};
      return {status: 401, body: {appId, appEnvironmentId, gatewayEnvironmentId, attemptId, revision, nonce, thumbprint: binding.thumbprint}};
    }
  };
}

// Opt in only after verifying FC invocation isolation and APIG header overwrite.
// The synchronous verifier must use trusted invocation context, never HTTP headers.
// Pass the original IncomingMessage and registered route constants, as above.
export function createApigGuard(isTrustedInvocation) {
  if (typeof isTrustedInvocation !== 'function') throw Error('APIG source verifier required');
  return function guard(req, method, path) {
    if (req.method !== method || req.url?.split('?', 1)[0] !== path ||
        !['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method) ||
        !/^\/internal\/api\/v1\/[A-Za-z0-9_~-]+(?:\/[A-Za-z0-9_~.-]+)*$/.test(path) ||
        path.split('/').some(segment => segment === '.' || segment === '..') ||
        path === '/internal/api/v1/teamclu-readiness') return {status: 404};
    try {
      const verified = isTrustedInvocation(req);
      if (verified instanceof Promise) verified.catch(() => {});
      if (verified !== true) return {status: 401};
      // Match the controller's generated name. This label carries no signed claims.
      const consumerName = req.headers['x-mse-consumer'];
      if (typeof consumerName !== 'string' || !/^tc-consumer-[a-f0-9]{24}$/.test(consumerName)) return {status: 401};
      return {consumerName};
    } catch {
      return {status: 401};
    }
  };
}
