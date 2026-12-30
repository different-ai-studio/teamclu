import { privateFcTriggerUrl } from "../apps-origin-auth.js";
import { isBindingRevision } from "./access.js";
import type { OperationFence } from "./operations.js";
import { createClient } from "@supabase/supabase-js";
import { appComputeAccount } from "../app-platform/index.js";
import { infraEnv } from "../app-platform/infra.js";
import { appsRegion } from "../app-platform/region.js";
import { readFunctionNamingMode, resolveAppFunctionName, type FunctionNamingMode } from "../apps-function-identity.js";
import { OSS_BUCKET } from "../oss.js";
import { appFilesPrefix, appStorageBucket } from "../provisioning/app-files.js";
import { pgNames, pgEndpoints, type PgReservation } from "../provisioning/pg-name.js";
import { environmentCode } from "./create.js";
import { uuid } from "./inventory.js";
import { environmentUnavailable, type Target } from "./resolve.js";
import type { Resource } from "./classify.js";

type Binding = {
  purpose: Resource["kind"] | "function_address"; external_id: string; resource_locator: string; account_id: string;
  region: string; is_exclusive: boolean; infra_profile: string | null; generation: number | string; subpath: string; manager: string;
  evidence: { readerRevision?: string; functionName?: string; version?: string; stableVersionId?: string; cleanupVersions?: Record<string, string>; permissions?: string[]; login?: boolean } | null;
};
type ResourceRow = {
  id: string; slug: string; org_id: string; app_code: string; infra_profile: string | null;
  function_naming_mode: FunctionNamingMode; fc_function_name: string | null; fc_region: string | null; oss_bucket: string | null;
};
type Snapshot = {
  initial?: boolean; app: ResourceRow; environmentId: string; code: string; generation: number | string;
  currentDeploymentId: string | null; bindings: Binding[];
};
type Client = { rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }> };

export type ResourceTarget = {
  restoreOperationId?: string;
  readerRevision?: string;
  deploymentAttemptId?: string;
  initial?: boolean;
  appId: string; orgId: string; environmentId: string; environmentCode: string; generation: number | string;
  currentDeploymentId: string | null; functionNamingMode: FunctionNamingMode;
  infraProfile: string | null; account: string; region: string; functionName: string; functionId: string | null;
  databasePin?: PgReservation;
  database: string; schema: string; role: string; reader: string; filePrefix: string; fileBucket: string;
  artifactBucket: string; artifactPrefix: string; artifactKey: string | null; bindings: readonly Binding[];
};

function check(ok: unknown): asserts ok {
  if (!ok) environmentUnavailable();
}

export function databaseReservation(names: Pick<PgReservation, "database" | "schema" | "role" | "reader">,
  profile: string | null, env: NodeJS.ProcessEnv): PgReservation {
  const region = appsRegion(env);
  const account = appComputeAccount(region, env);
  const instance = env.APPS_RDS_INSTANCE_ID;
  check(account && instance && /^[A-Za-z0-9_-]+$/.test(instance) && (!env.APPS_RDS_REGION || env.APPS_RDS_REGION === region));
  const { database, schema, role, reader } = names;
  const endpoints = pgEndpoints(env.APPS_DB_ADMIN_URL ?? "", env.APPS_DB_APP_URL);
  return { database, schema, role, reader, profile, account, region, instance, endpoints };
}

function validGeneration(value: string | number) {
  return typeof value === "number" ? Number.isSafeInteger(value) && value >= 0 : isBindingRevision(value);
}

function resolveSnapshot(s: Snapshot, deploymentId: string | null, env: NodeJS.ProcessEnv): ResourceTarget {
  const { app, environmentId, generation, currentDeploymentId, bindings } = s;
  const { id: appId, org_id: orgId, infra_profile: infraProfile, slug, app_code: appCode } = app;
  check(uuid.test(orgId) && validGeneration(generation) && Array.isArray(bindings));
  check(currentDeploymentId === null || uuid.test(currentDeploymentId));
  const code = environmentCode(s.code);
  const functionNamingMode = readFunctionNamingMode(app.function_naming_mode);
  const modern = functionNamingMode === "environment_code";
  const region = appsRegion(env);
  const account = appComputeAccount(region, env);
  check(account && (!app.fc_region || app.fc_region === region));
  const functionName = resolveAppFunctionName({ appId, slug, appCode, functionNamingMode,
    environmentCode: code, fcFunctionName: app.fc_function_name });
  check(/^[A-Za-z0-9_-]{1,128}$/.test(functionName));

  const { database, schema, role, reader } = pgNames({ orgId, appId, slug }, modern ? environmentId : undefined);
  const instance = env.APPS_RDS_INSTANCE_ID;
  const artifactBucket = env.APPS_OSS_BUCKET?.trim() || OSS_BUCKET(env);
  const fileBucket = appStorageBucket(app, { bucket: artifactBucket });
  const filePrefix = modern ? "env-files/" + environmentId + "/" : appFilesPrefix(appId);
  const artifactPrefix = modern ? "env-deployments/" + environmentId + "/" : "apps/" + appId + "/";
  const artifactKey = deploymentId === null ? null :
    artifactPrefix + (modern ? "" : "deploys/") + deploymentId + "/code.zip";

  const seen = new Set<string>();
  let functionId: string | null = null;
  let databasePin: PgReservation | undefined;
  for (const b of bindings) {
    const { purpose, external_id: id, subpath } = b;
    check(b.infra_profile === infraProfile && validGeneration(b.generation) && BigInt(b.generation) <= BigInt(generation));
    if (purpose === "cron") continue;
    check(b.account_id === account && b.region === region && id);
    const kind = ["storage", "artifact"].includes(purpose) ? "oss" :
      ["domain", "endpoint"].includes(purpose) ? "dns" : purpose;
    check(b.resource_locator === kind + ":" + id);
    const key = ["domain", "role", "image"].includes(purpose) ? purpose + ":" + id : purpose;
    check(!seen.has(key));
    seen.add(key);
    if (["database", "schema", "role"].includes(purpose)) {
      databasePin ??= databaseReservation({ database, schema, role, reader }, infraProfile, env);
      check(b.is_exclusive && b.evidence?.version === databasePin.endpoints);
    }
    switch (purpose) {
      case "function":
        check(app.fc_function_name && b.evidence?.functionName === functionName && /^[A-Za-z0-9_-]{1,128}$/.test(id) && !subpath);
        functionId = id;
        break;
      case "function_address": check(b.is_exclusive && app.fc_function_name === id && id === functionName && !subpath); break;
      case "log": check(subpath === functionName); break;
      case "database": check(id === instance + "/" + database && subpath === schema); break;
      case "schema": check(id === instance + "/" + database + "/" + schema && !subpath); break;
      case "role": check([instance + "/" + role, instance + "/" + reader].includes(id) && !subpath); break;
      case "storage": check(b.is_exclusive && id === fileBucket && subpath === filePrefix); break;
      case "artifact": check(b.is_exclusive && id === artifactBucket && subpath === artifactPrefix); break;
      case "image": case "repository": case "domain": case "endpoint": case "trigger": break;
      default: environmentUnavailable();
    }
  }
  if (functionId || seen.has("log")) check(seen.has("function_address"));
  check(functionId || !(currentDeploymentId || seen.has("trigger") || seen.has("endpoint")));
  const revisions = new Set(bindings.filter(b => b.purpose === "role").map(b => b.evidence?.readerRevision));
  const [readerRevision] = revisions;
  check(revisions.size <= 1 && (readerRevision === undefined || uuid.test(readerRevision)));
  return { appId, orgId, environmentId, ...(readerRevision && { readerRevision }), environmentCode: code, ...(s.initial !== undefined && { initial: s.initial }), generation, currentDeploymentId,
    functionNamingMode, infraProfile, account, region, functionName, functionId, database, schema, role,
    reader, ...(databasePin ? { databasePin } : {}), filePrefix, fileBucket, artifactBucket, artifactPrefix, artifactKey, bindings };
}

/** Internal use only after app authorization. A legacy/shadow request stays on the old adapters. */
export async function resourceTarget(target: Target, deploymentId: string | null, db?: Client,
  env: NodeJS.ProcessEnv = process.env, observed?: Partial<ResourceRow>, fence?: OperationFence): Promise<ResourceTarget> {
  const { appId, environmentId } = target;
  check(target.mode === "active" && uuid.test(appId) && environmentId && uuid.test(environmentId));
  check(deploymentId === null || uuid.test(deploymentId));
  try {
    const client = db ?? createClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    }).schema("amux");
    const { data, error } = fence
      ? await client.rpc("read_environment_deploy_target", { p_fence: fence })
      : await client.rpc("read_app_environment_resources", { p_app: appId, p_environment: environmentId });
    const s = data as Snapshot;
    if (error) environmentUnavailable();
    return verifiedResources(target, deploymentId, s, env, observed, fence);
  } catch {
    environmentUnavailable();
  }
}

/** Validate resources returned alongside an authorized environment projection
 * without starting another database request. */
export function verifiedResources(target: Target, deploymentId: string | null, s: Snapshot,
  env: NodeJS.ProcessEnv, observed?: Partial<ResourceRow>, fence?: OperationFence): ResourceTarget {
  const { appId, environmentId } = target;
  check(target.mode === "active" && uuid.test(appId) && environmentId && uuid.test(environmentId));
  check(deploymentId === null || uuid.test(deploymentId));
  try {
    check(s?.app?.id === appId && s.environmentId === environmentId);
    if (fence) {
      check(fence.appId === appId && fence.environmentId === environmentId && String(s.generation) === fence.generation);
      check(typeof s.initial === "boolean" && (s.initial || s.app.function_naming_mode === "environment_code"));
    }
    if (observed) {
      for (const key of Object.keys(s.app) as (keyof ResourceRow)[]) {
        check(!(key in observed) || (observed[key] ?? null) === s.app[key]);
      }
    }
    const resources = resolveSnapshot(s, deploymentId, infraEnv(s.app.infra_profile, env));
    if (fence) {
      check(fence.attemptId && uuid.test(fence.attemptId));
      resources.deploymentAttemptId = fence.attemptId;
    }
    return resources;
  } catch {
    environmentUnavailable();
  }
}

export function functionBinding(resources: ResourceTarget, raw: any) {
  const body = raw?.body ?? raw;
  const { functionName: name, account, region, infraProfile: profile, functionId } = resources;
  check(body?.functionName === name && body.functionArn === "acs:fc:" + region + ":" + account + ":functions/" + name &&
    typeof body.functionId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(body.functionId) &&
    (!functionId || functionId === body.functionId));
  const project = body.logConfig?.project;
  const store = body.logConfig?.logstore;
  if (project || store) check(project && store && /^[A-Za-z0-9_-]+$/.test(project) && /^[A-Za-z0-9_-]+$/.test(store));
  return { name, account, region, profile, id: body.functionId as string, ...(project ? { log: project + "/" + store } : {}) };
}

/** Resolve the existing site from a validated resource snapshot and its
 * serving receipt. Newly-created functions use the separate first-site path. */
function servingFunction(r: ResourceTarget, servingDeploymentId: string, storedEndpoint: string) {
  const { appId, environmentId, account: accountId, region, functionName, functionId } = r;
  const endpoint = privateFcTriggerUrl(storedEndpoint, region);
  check(endpoint && functionId && servingDeploymentId && r.currentDeploymentId === servingDeploymentId);
  const binding = (kind: Binding["purpose"]) => r.bindings.find(b => b.purpose === kind);
  const fn = binding("function"), trigger = binding("trigger"), address = binding("endpoint");
  check(fn?.is_exclusive && fn.external_id === functionId);
  if (address) check(address.is_exclusive && address.external_id === new URL(endpoint).hostname);
  return { target: { appId, environmentId, accountId, region, functionName, functionId }, endpoint, trigger };
}

export function existingFcEntry(r: ResourceTarget, servingDeploymentId: string, storedEndpoint: string) {
  const { target, endpoint, trigger } = servingFunction(r, servingDeploymentId, storedEndpoint);
  check(trigger?.is_exclusive && trigger.external_id);
  return { target, endpoint, triggerId: trigger.external_id };
}

// Single-environment receipts persisted the function but omitted the HTTP trigger.
// Discovery is provisional. protectLatest rechecks it before the atomic publish checkpoint.
export async function baselineEntry(r: ResourceTarget, servingId: string, storedEndpoint: string,
  entry: Pick<import("./fc-adopt.js").StableEntry, "inspect">) {
  const { target, endpoint, trigger } = servingFunction(r, servingId, storedEndpoint);
  if (trigger) return existingFcEntry(r, servingId, storedEndpoint);
  check(r.initial === true);
  const { trigger: observed } = await entry.inspect(target);
  check(observed?.qualifier === "LATEST" && observed.endpoint === endpoint &&
    /^[A-Za-z0-9_-]{1,128}$/.test(observed.triggerId));
  return { target, endpoint, triggerId: observed.triggerId };
}
