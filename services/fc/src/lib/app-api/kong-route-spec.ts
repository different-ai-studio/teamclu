import type { ScopedBinding, ScopedOrigin } from './scoped-bindings.js';
import { scopedSignerConfig } from './scoped-jwt-contract.js';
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
  assertLegacyRoute(input);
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
  return emit(input, name, environmentOwnerTags(input.environmentId), input.callerAppIds.map(id=>'app-'+id).sort(),
    input.fcOriginAuth ? (input.attemptId ? {
      environmentId: input.environmentId, targetAppId: input.targetAppId,
      originHost: upstream.hostname, attemptId: input.attemptId,
    } : {}) : undefined,
    { issuer: APP_INTERNAL_JWT_ISSUER, target_app_id: input.targetAppId, key_id: input.keyId,
      private_key_location: input.privateKeyPath, header: APP_INTERNAL_JWT_HEADER, include_credential_type: false });
}

// Strict allowlist prevents v2-only aliases from disappearing during v1 projection.
// A1 evidence carries a legacy routeId but the v1 publication inventory does not.
const legacyFields = new Set([
  'environmentId','teamId','targetAppId','gatewayHost','upstreamOrigin','method','path','callerAppIds',
  'keyId','privateKeyPath','fcOriginAuth','attemptId','appCode','appRevision','functionName','fcEndpoint',
  'keyRevision','publicKeyPem','thumbprint','version','filename',
]);
const evidenceFields = new Set(['routeId','gatewayId','providerAppId','method','path','enabled','intended','actual','version']);
export function assertLegacyRoute(input: object, evidence=false) {
  const fields=evidence?evidenceFields:legacyFields;
  if (('version' in input && input.version!==1) || Object.keys(input).some(field=>!fields.has(field)))
    throw Error('scoped route requires explicit v2 inventory');
}

export type ScopedRoute = ScopedOrigin & {
  version: 2; target: ScopedBinding; callers: ScopedBinding[];
  routeId: string; bindingVersion: string; method: string; path: string; keyId: string;
};
export const SCOPED_TAG='teamclu-app-api-v2';
export const SCOPED_PREFIX='tc-app-api-v2-';

/** Only the server-side placement and verified deployment may supply the origin. */
export function compileScopedKongRoute(input: ScopedRoute): KongRouteSpec {
  const {target,callers,routeId,bindingVersion,attemptId,method,path,gatewayHost,upstreamOrigin} = input;
  assertUuid(routeId);
  assertUuid(attemptId);
  if (input.version!==2 || input.keyId!==target.keyId || target.secretId!==undefined ||
      !Array.isArray(callers) || callers.length>100 || callers.some(c=>c.keyId!==undefined || c.thumbprint!==undefined) ||
      typeof bindingVersion!=='string' || !/^[1-9][0-9]{0,18}$/.test(bindingVersion) || BigInt(bindingVersion)>9223372036854775807n ||
      typeof gatewayHost!=='string' || gatewayHost.length>253 ||
      !/^e-[0-9a-f]{32}\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(gatewayHost) ||
      typeof upstreamOrigin!=='string' ||
      !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?-vpc\.fcapp\.run$/.test(upstreamOrigin))
    throw Error('invalid scoped route');
  const signer=scopedSignerConfig(input.version,target,callers,method,path);
  const {gatewayEnvironmentId,teamId,appId,appEnvironmentId}=target;
  const name=SCOPED_PREFIX+createHash('sha256').update(
    [gatewayEnvironmentId,teamId,appEnvironmentId,routeId,bindingVersion].join('\0')).digest('hex').slice(0,32);
  return emit(input,name,[...environmentOwnerTags(gatewayEnvironmentId),SCOPED_TAG],
    callers.map(c=>'env-'+c.reservationId).sort(),
    // The existing origin token cache keys on the globally unique serving
    // attempt. Only the RS256 signer schema accepts a target environment.
    {environmentId:gatewayEnvironmentId,targetAppId:appId,
      originHost:new URL(upstreamOrigin).hostname,attemptId},signer);
}

function emit(input:Pick<ApprovedRoute,'gatewayHost'|'method'|'path'|'upstreamOrigin'>, name:string,
  tags:string[], allow:string[], origin:Record<string,unknown>|undefined, signer:Record<string,unknown>):KongRouteSpec {
  const service = { name, url: input.upstreamOrigin, tls_verify: true as const, tls_verify_depth: 5, tags }, serviceRef = { name };
  const plugin = (name: string, config: Record<string, unknown>) => ({ name, service: serviceRef, enabled: true as const, protocols: ['http'] as ['http'], config, tags });
  return { service, route: { name, service: serviceRef, expression: `http.host == ${JSON.stringify(input.gatewayHost)} && http.method == ${JSON.stringify(input.method)} && http.path == ${JSON.stringify(input.path)}`, priority: 100, strip_path: false, preserve_host: false, protocols: ['http'], tags }, plugins: [
    plugin('basic-auth', { hide_credentials: true, anonymous: null, realm: 'service' }),
    plugin('acl', { allow, deny: null, hide_groups_header: true }),
    ...(origin ? [plugin('teamclu-fc-origin', origin)] : []),
    plugin('kong-upstream-jwt', signer),
    plugin('request-transformer', { remove: { headers: ['X-TeamClu-Caller-App','X-TeamClu-User-Id','X-TeamClu-User-Email','X-TeamClu-Org-Id'] } }),
  ] };
}
