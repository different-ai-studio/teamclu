import { createHash } from 'node:crypto';
import { assertUuid, appJwtSigningKey, environmentOwnerTags, APP_INTERNAL_JWT_HEADER, APP_INTERNAL_JWT_ISSUER } from './runtime-types.js';
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const METHODS = new Set(['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS']);
/** All inputs must be derived from trusted server inventory and direct grants, never a request body. */
export interface ApprovedRoute {
  environmentId: string; teamId: string; targetAppId: string; gatewayHost: string;
  upstreamOrigin: string; method: string; path: string; callerAppIds: string[];
  keyId: string; privateKeyPath: string; fcOriginAuth?: true; attemptId?: string;
}
export interface KongRouteSpec {
  service: { name: string; url: string; tls_verify: true; tls_verify_depth: number; tags: string[] };
  route: { name: string; service: { name: string }; expression: string; priority: number; strip_path: false; preserve_host: false; protocols: ['http']; tags: string[] };
  plugins: { name: string; service: { name: string }; enabled: true; protocols: ['http']; config: Record<string, unknown>; tags: string[] }[];
}
/** Selected from 6d0c369e2, tightened for immutable v1 keys, deployment scope and HTTPS. */
export function compileKongRoute(input: ApprovedRoute): KongRouteSpec {
  assertUuid(input.environmentId); assertUuid(input.teamId); assertUuid(input.targetAppId);
  if (typeof input.gatewayHost !== 'string' || !HOST.test(input.gatewayHost)) throw Error('invalid gateway host');
  if (!METHODS.has(input.method)) throw Error('unsupported HTTP method');
  // Deliberately narrow literals: no encodings, slash aliases, trailing slash or dot segments.
  if (typeof input.path !== 'string' || !/^\/internal\/api\/v1\/[A-Za-z0-9_~-]+(?:\/[A-Za-z0-9_~.-]+)*$/.test(input.path) || input.path.split('/').some(s=>s==='.'||s==='..')) throw Error('literal internal API path required');
  if (!Array.isArray(input.callerAppIds) || !input.callerAppIds.length || new Set(input.callerAppIds).size !== input.callerAppIds.length) throw Error('distinct approved callers required');
  input.callerAppIds.forEach(assertUuid);
  const key = appJwtSigningKey(input.targetAppId);
  if (input.keyId !== key.keyId || input.privateKeyPath !== key.privateKeyPath) throw Error('invalid v1 signing key binding');
  if (typeof input.upstreamOrigin !== 'string') throw Error('invalid trusted upstream');
  let upstream: URL;
  try { upstream = new URL(input.upstreamOrigin); } catch { throw Error('invalid trusted upstream'); }
  if (upstream.protocol !== 'https:' || !HOST.test(upstream.hostname) || upstream.username || upstream.password || upstream.pathname !== '/' || upstream.search || upstream.hash || (upstream.port && upstream.port !== '443')) throw Error('trusted HTTPS origin required');
  // No URL aliases (uppercase hostname, :443, slash, fragments) in compiler identity.
  if (input.upstreamOrigin !== upstream.origin) throw Error('canonical HTTPS origin required');
  if (input.attemptId !== undefined) {
    assertUuid(input.attemptId);
    if (!input.fcOriginAuth) throw Error('origin binding requires authentication');
  }
  const name = `tc-app-api-${createHash('sha256').update([input.environmentId,input.teamId,input.targetAppId,input.gatewayHost,input.method,input.path].join('\0')).digest('hex').slice(0,24)}`;
  const tags = environmentOwnerTags(input.environmentId), service = { name, url: upstream.origin, tls_verify: true as const, tls_verify_depth: 5, tags }, serviceRef = { name };
  const plugin = (name: string, config: Record<string, unknown>) => ({ name, service: serviceRef, enabled: true as const, protocols: ['http'] as ['http'], config, tags });
  return { service, route: { name, service: serviceRef, expression: `http.host == ${JSON.stringify(input.gatewayHost)} && http.method == ${JSON.stringify(input.method)} && http.path == ${JSON.stringify(input.path)}`, priority: 100, strip_path: false, preserve_host: false, protocols: ['http'], tags }, plugins: [
    plugin('basic-auth', { hide_credentials: true, anonymous: null, realm: 'service' }),
    plugin('acl', { allow: input.callerAppIds.map(id=>`app-${id}`).sort(), deny: null, hide_groups_header: true }),
    ...(input.fcOriginAuth === true ? [plugin('teamclu-fc-origin', input.attemptId ? {
      environmentId: input.environmentId, targetAppId: input.targetAppId,
      originHost: upstream.hostname, attemptId: input.attemptId,
    } : {})] : []),
    // Installed fork fixes RS256 / TTL=60. Its schema has no algorithm/TTL option.
    plugin('kong-upstream-jwt', { issuer: APP_INTERNAL_JWT_ISSUER, target_app_id: input.targetAppId, key_id: input.keyId, private_key_location: input.privateKeyPath, header: APP_INTERNAL_JWT_HEADER, include_credential_type: false }),
    plugin('request-transformer', { remove: { headers: ['X-TeamClu-Caller-App','X-TeamClu-User-Id','X-TeamClu-User-Email','X-TeamClu-Org-Id'] } }),
  ] };
}
