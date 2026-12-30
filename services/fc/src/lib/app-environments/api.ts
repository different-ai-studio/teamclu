import { createClient } from "@supabase/supabase-js";
import { assertLegacyRoute } from "../app-api/kong-route-spec.js";
import type { ApprovedKongSnapshot, KongPublicationAdmin } from "../app-api/kong-publication.js";
import { verifyMixedGateway, verifyKongConfig, type ScopedGatewayEvidence } from "./kong.js";
import { createDirectKongReader, createDirectKongFetch, DEV_KONG_ADMIN_ORIGIN } from "../app-api/direct-kong-admin.js";
import { readStageOneManagementConfig } from "../app-api/stage-one.js";
import { loadRegistry } from "../app-api/kong-registry.js";
import { uuid } from "./inventory.js";

type Deployment = "dev" | "prod";
type Edge = {
  routeId: string;
  gatewayId: string;
  providerAppId: string;
  method: string;
  path: string;
  enabled: boolean;
  intended: string[];
  actual: string[];
};
export type ApiEvidence = {
  appId: string;
  appIds: string[];
  state: "ready" | "wait" | "block";
  staged: boolean;
  revision: string;
  gateways: string[];
  edges: Edge[];
};
export type ApiResult = ApiEvidence | { state: "block" };
type Source = {
  platform: string;
  rpc: (
    name: "app_environment_api_evidence",
    args: { p_app_id: string },
  ) => PromiseLike<{ data: unknown; error: unknown }>;
};

function clientFor(deployment: Deployment) {
  const platform = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const pins = JSON.parse(process.env.APP_INVENTORY_PINS || "{}");
  if (
    !platform ||
    !key ||
    platform !== pins[deployment]?.platform ||
    platform === pins[deployment === "dev" ? "prod" : "dev"]?.platform
  )
    throw Error();
  return createClient(platform, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  }).schema("amux");
}

function ids(xs: string[]) {
  return (
    Array.isArray(xs) && xs.every((x, i) => typeof x === "string" && uuid.test(x) && (!i || xs[i - 1] < x))
  );
}

function valid(e: ApiEvidence, appId: string) {
  if (Array.isArray(e?.edges)) e.edges.forEach(edge=>assertLegacyRoute(edge,true));
  return (
    e?.appId === appId &&
    ids(e.appIds) &&
    e.appIds.includes(appId) &&
    ids(e.gateways) &&
    typeof e.staged === "boolean" &&
    typeof e.revision === "string" &&
    /^[0-9a-f]{64}$/.test(e.revision) &&
    Array.isArray(e.edges) &&
    e.edges.every(
      (r, i) =>
        uuid.test(r.routeId) &&
        (!i || e.edges[i - 1].routeId < r.routeId) &&
        e.gateways.includes(r.gatewayId) &&
        e.appIds.includes(r.providerAppId) &&
        typeof r.enabled === "boolean" &&
        typeof r.method === "string" &&
        typeof r.path === "string" &&
        ids(r.intended) &&
        ids(r.actual) &&
        r.intended.every((x) => e.appIds.includes(x)) &&
        r.actual.every((x) => r.enabled && r.intended.includes(x)),
    )
  );
}

export function buildApiReader(deployment: Deployment, adapter?: Source) {
  return async (appId: string): Promise<ApiResult> => {
    try {
      if (!uuid.test(appId) || (adapter && !adapter.platform)) throw Error();
      const name = "app_environment_api_evidence";
      const args = { p_app_id: appId };
      const { data, error } = adapter
        ? await adapter.rpc(name, args)
        : await clientFor(deployment).rpc(name, args);
      const e = data as ApiEvidence;
      if (error || !valid(e, appId) || !["wait", "block", "ready"].includes(e.state)) throw Error();
      return e.state === "block" ? { state: "block" } : e;
    } catch {
      throw Error("api_probe_failed");
    }
  };
}

// A single registry-backed controller owns the trusted dev Admin endpoint.
// Never infer an endpoint from a gateway UUID or use dev as a prod fallback.
export async function verifyGateways(
  deployment: Deployment, evidence: ApiEvidence[],
  mixed?: {snapshot: ApprovedKongSnapshot; evidence: ScopedGatewayEvidence; current: () => Promise<void>},
  reader?: KongPublicationAdmin,
): Promise<void> {
  try {
    if (evidence.some((e) => e.state !== "ready" || !valid(e, e.appId))) throw Error();
    const ids = new Set(evidence.flatMap((e) => e.gateways));
    if (mixed) ids.add(mixed.evidence.gatewayEnvironmentId);
    if (!ids.size) return;
    const config = readStageOneManagementConfig();
    if (
      deployment !== "dev" ||
      ids.size !== 1 ||
      !config ||
      !ids.has(config.environmentId) ||
      !(config.defaultAccess || config.teamAllowlist) ||
      process.env.APP_API_DIRECT_KONG_ENABLED !== "true" ||
      process.env.APP_API_DIRECT_KONG_ADMIN_ORIGIN !== DEV_KONG_ADMIN_ORIGIN
    )
      throw Error();
    if (mixed) {
      if (!config.defaultAccess || config.disabled || process.env.APP_API_SCOPED_KONG_ENABLED !== "true") throw Error();
      const admin = reader ?? createDirectKongReader(config.environmentId, { origin: DEV_KONG_ADMIN_ORIGIN });
      await verifyMixedGateway(evidence, mixed.evidence, mixed.snapshot, admin, mixed.current);
      return;
    }
    const client = clientFor(deployment);
    const registry = await loadRegistry(config, null, async (name, args) => {
      const { data, error } = await client.rpc(name, args).abortSignal(AbortSignal.timeout(10000));
      if (error) throw Error();
      return data;
    });
    if (config.disabled && registry.size) throw Error();
    const send = createDirectKongFetch({ origin: DEV_KONG_ADMIN_ORIGIN });
    await verifyKongConfig(config.environmentId, evidence, registry, send);
  } catch {
    throw Error("gateway_probe_failed");
  }
}

// The integrated inventory itself requires Stage 2B. Missing RPCs never prove absence.
export async function verifyApiEdges(appId: string): Promise<"absent" | "ready" | "wait" | "block"> {
  try {
    const pins = JSON.parse(process.env.APP_INVENTORY_PINS || "{}");
    const targets = (["dev", "prod"] as const).filter((d) => pins[d]?.platform === process.env.SUPABASE_URL);
    if (targets.length === 1) return (await buildApiReader(targets[0])(appId)).state;
  } catch {
    // Invalid operator configuration.
  }
  return "block";
}

/** Server facts only. 4B supplies readiness and operations and owns resolution. */
export function apiEnvironmentFacts(snapshot: import("./snapshot.js").EnvironmentSnapshot, ready: boolean) {
  const { appId, appEnvironmentId, teamId, lifecycle, frozen, protected: protectedTarget,
    effectiveRole, gatewayEnvironmentIds, revision, currentDeploymentId } = snapshot;
  return {
    appId, appEnvironmentId, teamId, frozen, protected: protectedTarget, gatewayEnvironmentIds, revision,
    environmentAdmin: effectiveRole === "admin",
    active: lifecycle === "active" && ready === true && currentDeploymentId !== null,
    deleted: lifecycle === "recycled" || lifecycle === "purging" || lifecycle === "purged",
  };
}


// Service-only evidence. The legacy inventory RPC never selects a default environment for v2.
export { verifyScopedGateway, type ScopedGatewayEvidence } from "./kong.js";
export { verifyApigDeployment } from './apig.js';
