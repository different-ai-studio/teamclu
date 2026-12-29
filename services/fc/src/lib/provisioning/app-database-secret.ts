import type { OperationFence } from "../app-environments/operations.js";
import { createHash, randomBytes } from "node:crypto";
import { uuid } from "../app-environments/inventory.js";
import { functionBinding, type ResourceTarget } from "../app-environments/resources.js";
import { ApiError } from "../http-utils.js";
import { needsDatabase } from "../validation/app-type.js";
import { callerCredentialKind } from "../app-api/caller-credentials.js";
import { constantTimeEquals } from "./app-secrets.js";
import { ensureSecret, initialEnvironmentId, openScoped, readSecret } from "./environment-secrets.js";
import { checkedPgNames, pgEndpoints } from "./pg-name.js";
import {
  appConnectionString, connectForProvisioning, readAppsAdminUrl, readAppsAppUrl,
  resolveAppConnectionString, withDatabaseName, probeAppLogin,
} from "./app-postgres.js";

type Admin = Parameters<typeof readSecret>[0];
const keys = ["DATABASE_URL", "TEAMCLU_STORAGE_TOKEN", "TEAMCLU_ACTION_TOKEN", "TEAMCLU_CRON_SIGNING_KEY"] as const;
export type BoundRuntime = Readonly<Partial<Record<typeof keys[number], string>>> | null;

function unavailable(): never {
  throw new ApiError(409, "app_runtime_identity_unverified", "Cannot verify the current App runtime credentials.");
}

/** Native A1 stores the revision in source_ref. Shadow deployments use
 * shadow_deployment_id(app, source_ref), where source_ref is the original
 * attempt UUID or an observed legacy instance without an attempt. */
function receiptAttempt(r: ResourceTarget, deployment: {
  verified_id: string; source_ref: string; generation: number | string; idempotency_key: string;
}, body: any): string | null {
  const { verified_id: id, source_ref: source, generation, idempotency_key: key } = deployment;
  if (typeof generation === "number" ? !Number.isSafeInteger(generation) : !/^(0|[1-9][0-9]{0,18})$/.test(generation)) unavailable();
  const versionNumber = BigInt(generation);
  if (versionNumber > 0n && versionNumber <= BigInt(r.generation) && key === id) return id;
  if (versionNumber !== 0n || !source || key !== "shadow:" + source) unavailable();
  const scoped = createHash("sha256").update(Buffer.from(r.appId.replaceAll("-", ""), "hex"))
    .update(source).digest("hex").slice(0, 32);
  if (id.replaceAll("-", "") !== scoped) unavailable();
  if (uuid.test(source)) return source;

  // Mirror the inventory's legacy-adoption observation. It is not a UUID
  // and must never be submitted to the receipt table's attempt_id filter.
  const container = body.customContainerConfig;
  const version = container ? /@sha256:([a-f0-9]{64})$/.exec(container.resolvedImageUri)?.[1] : body.codeChecksum;
  if (!version) unavailable();
  const identity = JSON.stringify([r.account, r.region, r.appId, r.functionId, container ? "image" : "zip", version]);
  if (source !== "legacy-adoption:" + createHash("sha256").update(identity).digest("hex")) unavailable();
  return null;
}

type ServingCaller = {
  id: string; gatewayId: string; attemptId: string; revision: number; appRevision: string; ciphertextHash: string;
};

// Starting a lifecycle clears the old ACK. The current A1 deployment still
// identifies the serving attempt, independently of the next authorization.
async function servingCaller(admin: Admin, r: ResourceTarget, attemptId: string,
  receipt: { caller_id: string; environment_id: string; app_revision: string },
  values: Record<string, string>): Promise<ServingCaller> {
  const { appId, environmentId: appEnvironmentId } = r;
  const gatewayId = receipt.environment_id;
  const kind = callerCredentialKind(gatewayId, appId);
  const { data: c, error } = await admin.from("app_api_callers")
    .select("id,username,secret_id,secret_kind,credential_revision")
    .eq("app_id", appId).eq("app_environment_id", appEnvironmentId)
    .eq("environment_id", gatewayId).eq("id", receipt.caller_id).maybeSingle();
  if (error || !c?.secret_id || c.secret_kind !== kind || c.username !== "app-" + c.id ||
      c.username !== values.TEAMCLU_INTERNAL_API_USERNAME) unavailable();
  const result = await admin.from("app_secrets")
    .select("id,app_id,app_environment_id,kind,ciphertext,credential_revision,encryption_version,revoked_at")
    .eq("id", c.secret_id).eq("app_id", appId).eq("app_environment_id", appEnvironmentId).eq("kind", kind).maybeSingle();
  const secret = result.data;
  if (result.error || !secret || secret.credential_revision !== c.credential_revision) unavailable();
  const password = openScoped({ appId, appEnvironmentId, kind }, secret);
  if (!password || typeof values.TEAMCLU_INTERNAL_API_PASSWORD !== "string" ||
      !constantTimeEquals(password, values.TEAMCLU_INTERNAL_API_PASSWORD)) unavailable();
  return { id: c.id, gatewayId, attemptId, revision: c.credential_revision, appRevision: receipt.app_revision,
    ciphertextHash: createHash("sha256").update(secret.ciphertext).digest("hex") };
}

/** Use only the protected A1 snapshot under its operation fence. A provider
 * outage, dangling binding or stray function never counts as a first deploy. */
export async function readBoundRuntime(admin: Admin, r: ResourceTarget,
  read: (name: string, region: string, profile: string | null) => Promise<any>,
  { caller, exists, fence }: {
    fence?: OperationFence;
    caller?: ServingCaller;
    exists?: (name: string, region: string, profile: string | null) => Promise<boolean>;
  } = {}): Promise<BoundRuntime> {
  try {
    if (fence) {
      if (caller || r.initial === undefined || fence.appId !== r.appId || fence.environmentId !== r.environmentId ||
          fence.generation !== String(r.generation)) unavailable();
    } else if (await initialEnvironmentId(admin, r.appId) !== r.environmentId) unavailable();
    const id = r.currentDeploymentId;
    if (!!id !== !!r.functionId) unavailable();
    if (!id) {
      // Only a definitive negative from the publisher's scoped lookup is safe.
      if (caller || !exists || await exists(r.functionName, r.region, r.infraProfile) !== false) unavailable();
      return null;
    }
    const raw = await read(r.functionName, r.region, r.infraProfile);
    functionBinding(r, raw);
    const body = raw?.body ?? raw;
    const values = body.environmentVariables;
    if ((body.state != null && body.state !== "Active") ||
        (body.lastUpdateStatus != null && body.lastUpdateStatus !== "Successful") ||
        !values || typeof values !== "object" || Array.isArray(values) ||
        (fence && (!r.initial || values.TEAMCLU_APP_ENVIRONMENT_ID !== undefined) &&
          values.TEAMCLU_APP_ENVIRONMENT_ID !== r.environmentId) ||
        (values.TEAMCLU_APP_ID !== undefined && values.TEAMCLU_APP_ID !== r.appId)) unavailable();
    const deployment = await admin.from("app_environment_deployments").select(
      fence ? "verified_id, source_ref, generation::text, idempotency_key" : "verified_id, source_ref, generation, idempotency_key")
      .eq("environment_id", r.environmentId).eq("verified_id", id).maybeSingle();
    if (deployment.error || deployment.data?.verified_id !== id) unavailable();
    // Ordinary A1 commits have a verified environment pointer and function
    // binding. When Stage One also recorded a provider marker it must agree.
    const attempt = receiptAttempt(r, deployment.data, body);
    const { data: receipt, error } = attempt ? await admin.from("app_api_stage_one_deploy_receipts")
      .select("function_name,provider_function_id,provider_deploy_marker,artifact_kind,artifact_identity," +
        "app_environment_id,environment_id,caller_id,caller_revision,caller_ciphertext_hash,app_revision,build_revision")
      .eq("app_id", r.appId).eq("attempt_id", attempt).maybeSingle() : { data: null, error: null };
    if (error || (fence && receipt?.caller_id) || (receipt && (receipt.function_name !== r.functionName ||
        receipt.provider_function_id !== r.functionId || receipt.provider_deploy_marker !== values.TEAMCLU_DEPLOY_MARKER))) unavailable();
    // Preflight supplies its own independently scanned Caller and checks
    // both FC values. Finalize must resolve the historic binding itself.
    if (!caller && receipt?.caller_id && attempt) caller = await servingCaller(admin, r, attempt, receipt, values);
    if (!caller && (values.TEAMCLU_INTERNAL_API_USERNAME !== undefined ||
        values.TEAMCLU_INTERNAL_API_PASSWORD !== undefined)) unavailable();
    // A deployed Caller must be proven by this exact verified attempt. A
    // Forge Git revision may differ from the build revision in source_ref.
    if (caller && (!attempt || caller.attemptId !== attempt || !receipt ||
        receipt.app_environment_id !== r.environmentId || receipt.environment_id !== caller.gatewayId ||
        receipt.caller_id !== caller.id || receipt.caller_revision !== caller.revision ||
        receipt.caller_ciphertext_hash !== caller.ciphertextHash || receipt.app_revision !== caller.appRevision ||
        receipt.app_revision !== values.TEAMCLU_INTERNAL_API_DEPLOY_REVISION ||
        receipt.build_revision !== values.TEAMCLU_INTERNAL_API_BUILD_REVISION ||
        (deployment.data.generation > 0 && deployment.data.source_ref?.toLowerCase() !== receipt.build_revision))) unavailable();
    if (receipt) {
      const artifact = receipt.artifact_identity;
      const matches = receipt.artifact_kind === "fc-zip-checksum"
        ? !body.customContainerConfig && /^[0-9]{1,20}$/.test(artifact) && body.codeChecksum === artifact
        : receipt.artifact_kind === "image-sha256" && /^[0-9a-f]{64}$/.test(artifact) &&
          body.customContainerConfig?.resolvedImageUri?.toLowerCase().endsWith("@sha256:" + artifact) &&
          body.state === "Active" && body.lastUpdateStatus === "Successful";
      if (!matches) unavailable();
    }
    const result: Partial<Record<typeof keys[number], string>> = {};
    for (const key of keys) {
      if (values[key] === undefined) continue;
      if (typeof values[key] !== "string" || !values[key]) unavailable();
      result[key] = values[key];
    }
    return result;
  } catch {
    // Provider errors can contain the complete FC environment.
    unavailable();
  }
}

type Context = {
  fence?: OperationFence;
  admin: Admin; resources: ResourceTarget; env: NodeJS.ProcessEnv; runtime: BoundRuntime;
  deployedType: string | null; appId: string; orgId: string; slug: string;
  checkFence(): Promise<void>;
};

async function usingDb<T>(url: string, fn: (sql: ReturnType<typeof connectForProvisioning>) => Promise<T>) {
  const sql = connectForProvisioning(url);
  try { return await fn(sql); }
  finally { await sql.end({ timeout: 5 }); }
}

function validPassword(value: string) {
  // Legacy provisioning and V2 both mint base64url. Reject alternate SQL
  // representations, including pre-hashed Postgres password strings.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value) || /^md5[a-f0-9]{32}$/i.test(value)) unavailable();
  return value;
}

async function inspectPassword(c: Omit<Context, "checkFence">) {
  const { resources: r, appId, admin, runtime, env } = c;
  const { database, schema, role } = checkedPgNames(c);
  const adminUrl = readAppsAdminUrl(env), appUrl = readAppsAppUrl(env);
  const pin = r.databasePin;
  if (!adminUrl || !pin || pin.endpoints !== pgEndpoints(adminUrl, appUrl) ||
      pin.account !== r.account || pin.instance !== env.APPS_RDS_INSTANCE_ID ||
      pin.region !== r.region || pin.profile !== r.infraProfile ||
      pin.database !== database || pin.schema !== schema || pin.role !== role ||
      Boolean(runtime) !== Boolean(r.currentDeploymentId) ||
      (c.fence ? c.fence.appId !== appId || c.fence.environmentId !== r.environmentId ||
        c.fence.generation !== String(r.generation) : await initialEnvironmentId(admin, appId) !== r.environmentId)) unavailable();
  const base = withDatabaseName(adminUrl, database);
  const connection = (password: string) => appConnectionString(base, role, schema, password);
  let live: string | undefined;
  if (runtime?.DATABASE_URL !== undefined) {
    // FC supplies only the candidate password. Never connect to a URL read
    // from a function, even when its visible host looks familiar.
    live = validPassword(decodeURIComponent(new URL(runtime.DATABASE_URL).password));
    if (runtime.DATABASE_URL !== resolveAppConnectionString(connection(live), adminUrl, appUrl, env)) unavailable();
  } else if (runtime && needsDatabase(c.deployedType ?? "data_app")) unavailable();

  const scope = { appId, appEnvironmentId: r.environmentId, kind: "database_password" };
  const saved = await readSecret(admin, scope, undefined, c.fence);
  // Only a fixed A1 binding may predate durable database passwords.
  if (live !== undefined && (saved !== null ? saved !== live : r.initial === false)) unavailable();
  return { database, schema, role, adminUrl, base, connection, scope, saved, live };
}

/** Before cutover a serving legacy App may not yet have a saved password.
 * Check the same pinned login as release, without adopting or provisioning. */
export async function verifyServingDatabase(c: Omit<Context, "checkFence">) {
  try {
    const { live, connection } = await inspectPassword(c);
    if (!live) unavailable();
    await probeAppLogin(connection(live), c.resources);
  } catch { unavailable(); }
}

async function resolvePassword(c: Context) {
  const { resources: r, appId, admin, runtime } = c;
  const { database, schema, role, adminUrl, base, connection, scope, saved, live } = await inspectPassword(c);
  const [state] = await usingDb(adminUrl, sql => sql`
    select exists(select from pg_catalog.pg_database where datname = ${database}) as db,
      (select rolcanlogin from pg_catalog.pg_roles where rolname = ${role}) as login`);
  if (state.login === true) {
    const password = live ?? saved;
    if (!password || !state.db) unavailable();
    await probeAppLogin(connection(validPassword(password)), r);
    if (saved === null) {
      await c.checkFence();
      if (await ensureSecret(admin, scope, () => password, c.fence) !== password) unavailable();
    }
    return password;
  }
  if (live || (c.deployedType != null && needsDatabase(c.deployedType)) ||
      (state.login !== null && !state.db)) unavailable();
  let copyTag: string | undefined;
  if (state.db) {
    const [existing] = await usingDb(base, sql => sql`
      select to_regnamespace(${schema}) is not null as present,
        obj_description(to_regnamespace(${schema}), 'pg_namespace') as schema_tag,
        shobj_description(to_regrole(${role}), 'pg_authid') as role_tag`);
    if (state.login === false) {
      if (runtime) unavailable();
      if (c.fence && existing.role_tag?.startsWith("teamclu-offline:")) {
        const receipt = await admin.rpc?.("environment_uninstall", { p_action: "restore", p_input: c.fence });
        if (receipt?.error || !uuid.test(receipt?.data)) unavailable();
        const password = validPassword(saved ?? await ensureSecret(admin, scope, () => randomBytes(24).toString("base64url"), c.fence));
        await c.checkFence();
        if (!existing.present || !existing.role_tag.startsWith("teamclu-offline:" + receipt!.data + ":")) unavailable();
        // Keep both logins closed while migrations and the FC write run.
        r.restoreOperationId = receipt!.data;
        return password;
      }
      const { data: copy, error } = await admin.from("app_copy_jobs").select("id, resources")
        .eq("target_app_id", appId).eq("target_org_id", r.orgId).eq("target_environment_id", r.environmentId)
        .eq("status", "succeeded").maybeSingle();
      if (error || copy?.resources?.schemaProvisioned !== true || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(copy.id)) unavailable();
      copyTag = "teamclu-app-copy-v1:" + copy.id;
      if (existing.schema_tag !== copyTag || existing.role_tag !== copyTag) unavailable();
    } else if (existing.present) unavailable();
  }

  await c.checkFence();
  const password = validPassword(saved ?? await ensureSecret(admin, scope, () => randomBytes(24).toString("base64url"), c.fence));
  if (copyTag) {
    // Copy owns this exact pair, created transactionally with NOLOGIN.
    // Consume the bootstrap marker atomically with LOGIN. An operator
    // subsequently disabling this role must never trigger activation again.
    await c.checkFence();
    await usingDb(base, sql => sql.unsafe(`do $$ begin
      if not exists (select from pg_catalog.pg_roles where rolname='${role}' and not rolcanlogin
        and not rolsuper and not rolcreaterole and not rolcreatedb and not rolreplication and not rolbypassrls
        and shobj_description(oid, 'pg_authid') = '${copyTag}'
        and obj_description(to_regnamespace('${schema}'), 'pg_namespace') = '${copyTag}') then
        raise exception 'copy ownership conflict';
      end if;
      alter role ${role} login password '${password}';
      comment on role ${role} is '${copyTag}:activated';
    end $$`));
    await probeAppLogin(connection(password), r);
  }
  return password;
}

export async function resolveDatabasePassword(context: Context): Promise<string> {
  try { return await resolvePassword(context); }
  catch { unavailable(); }
}
