import { appManagedOriginHost, readFunctionNamingMode, type AppFunctionTarget, type FunctionNamingMode } from "./apps-function-identity.js";
import { createHmac } from 'node:crypto';
import { SignJWT } from 'jose';
// FC requires a nonempty claim mapping. This metadata is never a user identity
// or an authorization signal; only FC may populate it from the signed token.
export const ORIGIN_VERSION_HEADER = 'X-Teamclu-Origin-Version';
export const ORIGIN_VERSION_CLAIM_MAPPING = `header:version:${ORIGIN_VERSION_HEADER}`;
export type OriginKey = {
  version: string;
  masterKey: Uint8Array;
};
export type OriginAuthConfig = {
  activeKey: OriginKey;
  previousKey?: OriginKey;
  routeDomain: string;
};
export type OriginTarget = {
  originEnvironmentId?: string;
  environmentCode?: string | null;
  appCode?: string | null;
  functionNamingMode?: FunctionNamingMode;
  appId: string;
  slug: string;
};
export type OriginSecuritySummary = {
  status: 'protected' | 'legacy_unverified' | 'drift' | 'unavailable';
  internetUrlDisabled: boolean | null;
  customDomainAuth: 'jwt' | 'none' | 'unknown';
  httpsOnly: boolean | null;
  driftFields: string[];
};
function invalid(field: string): never {
  // Never attach parser/crypto errors: their messages can contain supplied secrets.
  throw new Error(`Invalid apps origin configuration: ${field}`);
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function readKey(value: unknown): OriginKey {
  if (!record(value) || Object.keys(value).some(k => k !== 'version' && k !== 'key'))
    invalid('keyring');
  if (typeof value.version !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value.version))
    invalid('key version');
  if (typeof value.key !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value.key))
    invalid('master key');
  const masterKey = Buffer.from(value.key, 'base64url');
  if (masterKey.length < 32 || masterKey.toString('base64url') !== value.key)
    invalid('master key');
  return { version: value.version, masterKey };
}
function hostnameValid(value: string): boolean {
  return value.length <= 253 && value.split('.').length >= 2 && value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}
function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (typeof value !== 'string' || !value.trim())
    invalid(name);
  return value;
}
export function readAppsOriginAuthConfig(env: NodeJS.ProcessEnv): OriginAuthConfig {
  let keyring: unknown;
  try {
    keyring = JSON.parse(required(env, 'APPS_FC_ORIGIN_KEYRING'));
  }
  catch {
    invalid('keyring');
  }
  if (!record(keyring) || Object.keys(keyring).some(k => k !== 'active' && k !== 'previous'))
    invalid('keyring');
  const activeKey = readKey(keyring.active);
  const previousKey = keyring.previous === undefined ? undefined : readKey(keyring.previous);
  if (previousKey?.version === activeKey.version)
    invalid('duplicate key version');
  const routeDomain = required(env, 'APPS_FC_ROUTE_DOMAIN').trim().toLowerCase();
  if (!hostnameValid(routeDomain))
    invalid('route domain');
  const config: OriginAuthConfig = {
    activeKey, ...(previousKey ? { previousKey } : {}), routeDomain,
  };
  return config;
}
function normalizedAppId(appId: string): string {
  if (typeof appId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId))
    invalid('application UUID');
  return appId.toLowerCase();
}
function deriveKey(key: OriginKey, appId: string, environmentId?: string): Buffer {
  const suffix = environmentId === undefined ? "" : ":" + normalizedAppId(environmentId);
  return createHmac('sha256', key.masterKey).update(`teamclu:fc-origin:${key.version}:${normalizedAppId(appId)}${suffix}`).digest();
}
/** Symmetric JWKS is a secret; use only when configuring FC through its management API. */
export function originJwks(config: OriginAuthConfig, appId: string, environmentId?: string): {
  keys: Array<{
    kty: 'oct';
    alg: 'HS256';
    use: 'sig';
    kid: string;
    k: string;
  }>;
} {
  return {
    keys: [config.activeKey, ...(config.previousKey ? [config.previousKey] : [])].map(key => ({
      kty: 'oct', alg: 'HS256', use: 'sig', kid: key.version,
      k: deriveKey(key, appId, environmentId).toString('base64url'),
    })),
  };
}
export async function signOriginToken(config: OriginAuthConfig, target: OriginTarget, hostname: string, now = new Date()): Promise<string> {
  const appId = normalizedAppId(target.appId);
  if (!hostnameValid(hostname))
    invalid('origin hostname');
  const issuedAt = Math.floor(now.getTime() / 1000);
  if (!Number.isFinite(issuedAt))
    invalid('token time');
  return new SignJWT({ version: config.activeKey.version, appId, originHost: hostname })
    .setProtectedHeader({ alg: 'HS256', kid: config.activeKey.version, typ: 'JWT' })
    .setIssuedAt(issuedAt).setExpirationTime(issuedAt + 60)
    .sign(deriveKey(config.activeKey, appId, target.originEnvironmentId));
}

/** Native trigger URLs are opaque provider IDs, so callers must also verify
 * ownership through GetTrigger for the resolved function before signing. */
export function privateFcTriggerUrl(endpoint: unknown, region: string): string | null {
  if (typeof endpoint !== "string" || !/^[a-z0-9-]+$/.test(region)) return null;
  const match = /^https:\/\/([a-z0-9-]+)\.([a-z0-9-]+)-vpc\.fcapp\.run\/?$/.exec(endpoint);
  return match?.[2] === region ? endpoint.replace(/\/$/, "") : null;
}

export function usesPrivateFcOrigin(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.APPS_FC_ORIGIN_MODE === "private-trigger-jwt";
}

/**
 * Only the exact managed HTTP/HTTPS origin can receive a platform credential.
 * Other existing legacy-mode endpoints retain unsigned forwarding. A canonical legacy
 * HTTP origin may be signed, but FC protection is established by readback.
 */
export function classifyOriginEndpoint(endpoint: string, target: OriginTarget, routeDomain: string): 'protected' | 'legacy' {
  const mode = readFunctionNamingMode(target.functionNamingMode);
  const domain = routeDomain.trim().toLowerCase();
  // Validate trusted identity before considering any legacy forwarding escape.
  const expectedHost = appManagedOriginHost(target, { APPS_FC_ROUTE_DOMAIN: domain });
  let url: URL;
  try { url = new URL(endpoint); } catch { invalid('origin endpoint'); }
  // URL normalizes backslashes, whitespace and dot segments. None may turn an
  // unusual stored endpoint into an authenticated destination.
  if (!/^https?:\/\//i.test(endpoint) || /[\s\\]/.test(endpoint) || url.username || url.password || !['http:', 'https:'].includes(url.protocol))
    invalid('origin endpoint');
  if (!domain) {
    if (mode === 'legacy' && url.hostname.endsWith('.fcapp.run')) return 'legacy';
    invalid('route domain');
  }
  if (!hostnameValid(domain)) invalid('route domain');
  const host = url.hostname.replace(/\.$/, '');
  if (mode === 'legacy' && host !== domain && !host.endsWith(`.${domain}`)) return 'legacy';
  normalizedAppId(target.appId);
  if (!expectedHost || !hostnameValid(expectedHost)) invalid('origin hostname');
  // Raw shape rejects paths that URL would normalize back to '/'. The
  // canonical origin has no nondefault port, query, fragment or path.
  // Keep signing existing HTTPS origins until their next normal deployment.
  if (url.hostname !== expectedHost || url.port || !/^https?:\/\/[^/?#]+\/?$/i.test(endpoint))
    invalid('origin endpoint');
  return 'protected';
}

/** Capture only a validated managed resource; historical external endpoints have no managed domain. */
export function appDeploymentOriginHost(target: AppFunctionTarget, endpoint?: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  const region = (env.APPS_REGION ?? env.REGION ?? "cn-shenzhen").trim();
  if (endpoint && usesPrivateFcOrigin(env) && privateFcTriggerUrl(endpoint, region)) return null;
  const host = appManagedOriginHost(target, env);
  if (!endpoint) return host;
  // Config-absent legacy installations never had a managed domain to clean up.
  if (!host && readFunctionNamingMode(target.functionNamingMode) === "legacy") return null;
  const kind = classifyOriginEndpoint(endpoint, { ...target, slug: target.slug ?? "" }, env.APPS_FC_ROUTE_DOMAIN ?? "");
  return kind === "protected" ? new URL(endpoint).hostname : null;
}
