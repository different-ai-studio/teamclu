import { assertUuid } from '../app-api/runtime-types.js';
import type { ServingBinding } from '../app-api/scoped-fc-readback.js';
import { ORIGIN_KEY, isInternalApiVariable } from '../app-api/internal-variables.js';
import { createHash } from "node:crypto";
import { appManagedOriginHost, resolveAppFunctionName } from "../apps-function-identity.js";
import { appFunctionTargetFromRow } from "../supabase-repo/shared.js";
import { privateFcTriggerUrl, usesPrivateFcOrigin, classifyOriginEndpoint, originJwks, readAppsOriginAuthConfig, type OriginAuthConfig, type OriginSecuritySummary, type OriginTarget } from "../apps-origin-auth.js";
import { ApiError } from "../http-utils.js";
import { appComputeAccount, resolveAppPlatform, type FunctionDeployEvidence } from "../app-platform/index.js";
import { appsRegion } from "../app-platform/region.js";
import { infraEnv, type InfraProfile } from "../app-platform/infra.js";

/** Only the fields required to compare a deployment may cross the API boundary. */
export function projectFunction(raw: any) {
  const body = raw?.body ?? raw;
  const config = body?.runtime === "custom-container" ? body?.customContainerConfig : body?.customRuntimeConfig;
  return {
    runtime: body?.runtime ?? null,
    command: config?.command ?? null,
    args: config?.args ?? null,
    port: config?.port ?? null,
    healthCheckPath: config?.healthCheckConfig?.httpGetUrl ?? null,
    // GetFunction returns FunctionLayer objects; create/update inputs use ARN strings.
    layers: Array.isArray(body?.layers) ? body.layers
      .map((layer: unknown) => typeof layer === "string" ? layer
        : layer && typeof layer === "object" ? (layer as { arn?: unknown }).arn : undefined)
      .filter((arn: unknown): arn is string => typeof arn === "string") : [],
    status: body?.status ?? null,
  };
}

export async function appFunctionExists(functionName: string, region: string, profile?: InfraProfile) {
  const { platform } = resolveAppPlatform(profile);
  if (!platform) throw Object.assign(new Error("FC credentials unavailable"), { code: "provider_unavailable" });
  return platform.compute.ops({ region }).functionExists(functionName);
}

export async function readAppFunction(functionName: string, region: string, profile?: InfraProfile) {
  const { platform } = resolveAppPlatform(profile);
  if (!platform) throw Object.assign(new Error("FC credentials unavailable"), { code: "provider_unavailable" });
  return platform.compute.getFunction(functionName, region) as Promise<any>;
}

export function providerErrorCode(error: unknown): string {
  if ((error as { statusCode?: unknown })?.statusCode === 404) return "function_missing";
  const code = (error as { code?: unknown })?.code;
  if (typeof code === "string" && /(?:FunctionNotFound|ResourceNotFound|NotFound)/i.test(code)) return "function_missing";
  return "provider_unavailable";
}

export function driftFields(start: any, provider: ReturnType<typeof projectFunction>, region: string, buildKind?: string): string[] {
  const expectedLayers = (start?.layers ?? []).map((layer: string) => {
    const match = /^([^:]+):(\d+)$/.exec(layer);
    return match ? `acs:fc:${region}:official:layers/${match[1]}/versions/${match[2]}` : layer;
  });
  const fields: string[] = [];
  if ((buildKind === "container" ? "custom-container" : start?.fcRuntime ?? null) !== provider.runtime) fields.push("fcRuntime");
  if (JSON.stringify(start?.command ?? null) !== JSON.stringify(provider.command)) fields.push("command");
  if (JSON.stringify(start?.args ?? []) !== JSON.stringify(provider.args ?? [])) fields.push("args");
  if ((start?.port ?? null) !== provider.port) fields.push("port");
  if ((start?.healthCheckPath?.trim() || null) !== provider.healthCheckPath) fields.push("healthCheckPath");
  if (JSON.stringify(expectedLayers) !== JSON.stringify(provider.layers)) fields.push("layers");
  return fields;
}


const ORIGIN_FIELDS = new Set([
  "originAuth", "originEndpoint", "originHost", "providerFunction", "disableURLInternet", "protocol", "routeConfig",
  "authConfig.authType", "authConfig.authInfo", "authConfig.TokenLookup", "authConfig.ClaimPassBy", "authConfig.JWKS", "authConfig.WhiteList",
  "extraHttpTriggers", "customDomainAliases",
  "getTrigger", "getCustomDomain", "listTriggers", "listCustomDomains",
]);
/** Whitelist at every response boundary, even for injected provider readers. */
export function projectOriginSecurity(raw?: any): OriginSecuritySummary {
  return {
    status: ["protected", "legacy_unverified", "drift", "unavailable"].includes(raw?.status) ? raw.status : "unavailable",
    internetUrlDisabled: typeof raw?.internetUrlDisabled === "boolean" ? raw.internetUrlDisabled : null,
    customDomainAuth: ["jwt", "none", "unknown"].includes(raw?.customDomainAuth) ? raw.customDomainAuth : "unknown",
    httpsOnly: typeof raw?.httpsOnly === "boolean" ? raw.httpsOnly : null,
    driftFields: Array.isArray(raw?.driftFields) ? [...new Set<string>(raw.driftFields.filter((field: unknown) => typeof field === "string" && ORIGIN_FIELDS.has(field)))] : [],
  };
}

/** The origin configuration as `profile`'s account sees it (its route domain). */
export function originAuthReader(profile?: InfraProfile): () => OriginAuthConfig {
  return () => readAppsOriginAuthConfig(infraEnv(profile));
}

/**
 * Strict and lazy: callers invoke this only after deploy authorization.
 * `readConfig` may be a profile name (the app's `infra_profile`) instead of a reader.
 */
export function validateAppOrigin(target: OriginTarget, readConfig: InfraProfile | (() => OriginAuthConfig) = null): { config: OriginAuthConfig; host: string } {
  if (typeof readConfig !== "function") readConfig = originAuthReader(readConfig);
  try {
    const config = readConfig();
    const publicDomain = process.env.APPS_PUBLIC_DOMAIN?.trim().toLowerCase().replace(/\.$/, "");
    if (publicDomain && config.routeDomain === publicDomain) throw new Error("route domain");
    const host = appManagedOriginHost(target, { APPS_FC_ROUTE_DOMAIN: config.routeDomain });
    if (!host) throw new Error("origin hostname");
    originJwks(config, target.appId, target.originEnvironmentId);
    return { config, host };
  } catch {
    // Parser/provider messages and their causes can contain supplied secrets.
    throw new ApiError(503, "origin_security_unavailable", "origin security unavailable: originAuth");
  }
}

/** A fresh management-plane read. Only the controller can supply the private
 * health + public rejection preflight and re-check the live SQL selection. */
export async function verifyApigOriginTrigger(
  live: ServingBinding, accountId: string, expectedEnv: Record<string, string>, signal: AbortSignal,
  preflight?: () => Promise<void>, env: NodeJS.ProcessEnv = process.env,
  current?: () => Promise<boolean>,
): Promise<{ endpoint: string; triggerId: string; exempt: boolean }> {
  try {
    signal.throwIfAborted();
    const { profile, region, target, receipt, upstreamOrigin: endpoint, triggerId } = live;
    assertUuid(live.appId);
    assertUuid(live.appEnvironmentId);
    const configured = infraEnv(profile, env);
    const key = expectedEnv[ORIGIN_KEY];
    const name = resolveAppFunctionName(target);
    if (live.state !== "serving" || typeof live.initial !== "boolean" || target.appId !== live.appId ||
        target.originEnvironmentId !== (live.initial ? undefined : live.appEnvironmentId) ||
        (!live.initial && target.functionNamingMode !== "environment_code") ||
        !usesPrivateFcOrigin(configured) || region !== "cn-hangzhou" ||
        !accountId || appComputeAccount(region, configured) !== accountId ||
        !triggerId || !/^[A-Za-z0-9_-]{1,128}$/.test(triggerId) ||
        !endpoint || privateFcTriggerUrl(endpoint, region) !== endpoint ||
        name !== target.fcFunctionName || !/^[A-Za-z0-9_-]{1,128}$/.test(name) ||
        typeof key !== "string" || key.length !== 43 || Buffer.from(key, "base64url").toString("base64url") !== key) throw Error();
    const { config } = validateAppOrigin(target, () => readAppsOriginAuthConfig(configured));
    const { platform } = resolveAppPlatform(profile);
    if (platform?.region !== region) throw Error();
    const ops = platform.compute.ops({ region, originAuth: config });
    if (!ops.verifyApigTrigger) throw Error();
    const functionArn = "acs:fc:" + region + ":" + accountId + ":functions/" + name;
    const verifyDeployment = async () => {
      signal.throwIfAborted();
      const observed = await platform.compute.getFunction(name, region, signal) as { functionArn?: string };
      if (observed?.functionArn !== functionArn) throw Error();
      verifyFunctionReceipt(observed, name, receipt, expectedEnv, "exact-internal-api");
      signal.throwIfAborted();
    };
    const exempt = await ops.verifyApigTrigger(name, target, { endpoint, triggerId, functionArn },
      verifyDeployment, signal, preflight, current);
    signal.throwIfAborted();
    if (typeof exempt !== "boolean" || (preflight && !exempt)) throw Error();
    return { endpoint, triggerId, exempt };
  } catch {
    throw Error("APIG origin trigger unverified");
  }
}

/** A deployment attestation must never reuse the proxy's positive trigger cache.
 * Keep the raw provider response (including other runtime secrets) inside this check. */
export async function verifyPrivateDeployment(
  endpoint: string,
  target: OriginTarget & { fcFunctionName: string },
  config: OriginAuthConfig,
  region: string,
  profile: InfraProfile,
  receipt: FunctionDeployEvidence,
  expectedEnv: Record<string, string>,
  signal: AbortSignal,
  envCheck: "subset" | "exact-internal-api" = "subset",
  expectedTriggerId?: string,
): Promise<void> {
  const name = resolveAppFunctionName(target);
  const { platform } = resolveAppPlatform(profile);
  if (!platform || platform.region !== region) throw Error("FC credentials unavailable");
  const ops = platform.compute.ops({ region, originAuth: config });
  const security = await ops.readPrivateOriginSecurity(name, target, endpoint, signal);
  if (security.status !== "protected" || !security.internetUrlDisabled || !security.httpsOnly || security.driftFields.length) {
    throw Error("Private trigger verification failed");
  }
  signal.throwIfAborted();
  if (expectedTriggerId !== undefined && await ops.readHttpTriggerId?.(name, signal) !== expectedTriggerId) {
    throw Error("Private trigger identity mismatch");
  }
  signal.throwIfAborted();
  const live: any = await platform.compute.getFunction(name, region, signal);
  verifyFunctionReceipt(live, name, receipt, expectedEnv, envCheck);
}

export function verifyFunctionReceipt(live: any, name: string, receipt: FunctionDeployEvidence,
  expectedEnv: Record<string, string>, envCheck: "subset" | "exact-internal-api") {
  const env = live?.environmentVariables;
  const { functionId, deployMarker, artifactKind, artifactIdentity } = receipt;
  const archive = artifactKind === "fc-zip-checksum";
  const artifactMatches = archive
    ? !live?.customContainerConfig && /^[0-9]{1,20}$/.test(artifactIdentity) && live?.codeChecksum === artifactIdentity
    : artifactKind === "image-sha256" && /^[a-f0-9]{64}$/.test(artifactIdentity) &&
      live?.customContainerConfig?.resolvedImageUri?.toLowerCase().endsWith("@sha256:" + artifactIdentity);
  // A verified ZIP receipt can have nullable status fields. The function ID,
  // deploy marker and archive checksum must still match that exact write.
  if (!artifactMatches || live?.functionName !== name || !functionId || live.functionId !== functionId ||
      (live.state !== "Active" && !(archive && live.state == null)) ||
      (live.lastUpdateStatus !== "Successful" && !(archive && live.lastUpdateStatus == null)) ||
      !/^[0-9a-f]{32}$/.test(deployMarker) || env?.TEAMCLU_DEPLOY_MARKER !== deployMarker ||
      (envCheck === "exact-internal-api" && Object.keys(env).some(key =>
        isInternalApiVariable(key) && !Object.hasOwn(expectedEnv, key))) ||
      Object.entries(expectedEnv).some(([key, value]) => env[key] !== value)) {
    throw Error("Private deployment receipt mismatch");
  }
}

// A native hostname is opaque. Verify it against the app's specific trigger,
// and share a short positive readback across concurrent asset requests.
const verifiedPrivateOrigins = new Map<string, { expiresAt: number; readback: Promise<string> }>();

export async function verifyAppPrivateOrigin(
  endpoint: string,
  target: OriginTarget & { fcFunctionName?: string | null },
  config: OriginAuthConfig,
  region: string,
  profile?: InfraProfile,
): Promise<void> {
  const functionName = resolveAppFunctionName(target);
  const keyDigest = createHash("sha256").update(JSON.stringify(originJwks(config, target.appId, target.originEnvironmentId))).digest("hex");
  const key = JSON.stringify([profile ?? null, region, functionName, endpoint, target.appId, keyDigest]);
  const now = Date.now();
  let entry = verifiedPrivateOrigins.get(key);
  if (!entry || entry.expiresAt <= now) {
    const { platform } = resolveAppPlatform(profile);
    if (!platform || platform.region !== region) throw new Error("FC credentials unavailable");
    const ops = platform.compute.ops({ region, originAuth: config });
    const readback = ops.readPrivateOrigin(functionName, target);
    entry = { expiresAt: now + 30_000, readback };
    if (verifiedPrivateOrigins.size >= 256) verifiedPrivateOrigins.delete(verifiedPrivateOrigins.keys().next().value!);
    verifiedPrivateOrigins.set(key, entry);
  }
  try {
    if (await entry.readback !== endpoint) throw new Error("FC trigger endpoint does not match the stored origin");
  } catch (error) {
    if (verifiedPrivateOrigins.get(key) === entry) verifiedPrivateOrigins.delete(key);
    throw error;
  }
}

type OriginRow = { origin_environment_id?: string; environment_code?: string; app_code?: string | null; function_naming_mode?: unknown; id: string; slug: string; fc_endpoint?: string | null; fc_function_name?: string | null; fc_region?: string | null; infra_profile?: string | null };
type OriginReader = (functionName: string, host: string, target: OriginTarget, config: OriginAuthConfig, region?: string | null, profile?: InfraProfile, signal?: AbortSignal) => Promise<OriginSecuritySummary>;
const readProviderOrigin: OriginReader = async (functionName, host, target, config, region, profile, signal) => {
  const { platform } = resolveAppPlatform(profile);
  if (!platform) throw new Error("provider unavailable");
  return platform.compute.ops({ region: region || platform.region, originAuth: config })
    .readOriginSecurity(functionName, host, target, signal);
};

/** No writes and no migration: existing HTTP/default endpoints retain their path. */
export async function readAppOriginSecurity(row: OriginRow, reader: OriginReader = readProviderOrigin, signal?: AbortSignal): Promise<OriginSecuritySummary> {
  const summary = projectOriginSecurity();
  let legacy = false;
  try {
    if (!row.fc_endpoint) return summary;
    const target = { ...appFunctionTargetFromRow(row), ...(row.origin_environment_id && {originEnvironmentId:row.origin_environment_id}) };
    const name = resolveAppFunctionName({ ...target, fcFunctionName: row.fc_function_name });
    const profile = row.infra_profile ?? null;
    const env = infraEnv(profile);
    const region = row.fc_region || appsRegion(env);
    if (usesPrivateFcOrigin() && privateFcTriggerUrl(row.fc_endpoint, region)) {
      const { config } = validateAppOrigin(target, profile);
      const platform = resolveAppPlatform(profile).platform;
      if (!platform || platform.region !== region) return { ...summary, driftFields: ["originAuth"] };
      const ops = platform.compute.ops({ region, originAuth: config });
      return projectOriginSecurity(await ops.readPrivateOriginSecurity(name, target, row.fc_endpoint, signal));
    }
    legacy = classifyOriginEndpoint(row.fc_endpoint, target, env.APPS_FC_ROUTE_DOMAIN ?? "") === "legacy";
    const { config, host } = validateAppOrigin(target, profile);
    if (!row.fc_function_name) return { ...summary, status: legacy ? "legacy_unverified" : "unavailable", driftFields: ["providerFunction"] };
    const actual = projectOriginSecurity(await reader(row.fc_function_name, host, target, config, row.fc_region, profile, signal));
    return { ...actual, status: legacy ? "legacy_unverified" : actual.status };
  } catch {
    return { ...summary, status: legacy ? "legacy_unverified" : "unavailable", driftFields: ["originAuth"] };
  }
}
