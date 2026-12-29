import { createServiceRoleClient } from "../supabase.js";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { callerCredentialKind } from "../app-api/caller-credentials.js";
import { infraEnv } from "../app-platform/infra.js";
import { readBoundRuntime, verifyServingDatabase } from "../provisioning/app-database-secret.js";
import { appFunctionExists, readAppFunction } from "../provisioning/app-runtime-info.js";
import { constantTimeEquals } from "../provisioning/app-secrets.js";
import {
  applicationKind, open, openScoped, requireAppSecretsEncryptionKey, secretModeEnabled, type SecretRow,
} from "../provisioning/environment-secrets.js";
import { needsDatabase } from "../validation/app-type.js";
import { resourceTarget } from "./resources.js";

type Admin = Parameters<typeof resourceTarget>[2] & { from(table: string): any };
type Read = Parameters<typeof readBoundRuntime>[2];
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
function check(value: unknown): asserts value {
  if (!value) throw Error();
}

// An exact count is mandatory. A PostgREST max-rows cap can be smaller than
// the requested page, so advance by the actual response length.
async function scan(admin: Admin, table: string, columns: string, keys = ["id"], flag?: string) {
  const rows: any[] = [];
  const seen = new Set<string>();
  let total: number;
  do {
    let q = admin.from(table).select(columns, { count: "exact" });
    if (flag) q = q.eq(flag, true);
    for (const key of keys) q = q.order(key);
    const { data, count, error } = await q.range(rows.length, rows.length + 199);
    total ??= count;
    check(!error && Array.isArray(data) && Number.isSafeInteger(count) && count === total &&
      rows.length + data.length <= total && (data.length || total === 0));
    for (const row of data) {
      const key = JSON.stringify(keys.map(k => row[k]));
      check(keys.every(k => row[k]) && !seen.has(key));
      seen.add(key);
      rows.push(row);
    }
  } while (rows.length < total);
  return rows;
}

const tokens = [
  ["TEAMCLU_STORAGE_TOKEN", "storage_token"],
  ["TEAMCLU_ACTION_TOKEN", "action_token"],
  ["TEAMCLU_CRON_SIGNING_KEY", "cron_signing_key"],
] as const;

async function audit(admin: Admin, read: Read, env: NodeJS.ProcessEnv, exists: typeof appFunctionExists) {
  requireAppSecretsEncryptionKey(env);
  check(!await secretModeEnabled(admin));
  const creation = await admin.from("app_environment_creation").select("enabled").eq("singleton",true).maybeSingle();
  check(!creation.error && creation.data?.enabled === true);
  const apps = await scan(admin, "apps",
    "id,org_id,slug,infra_profile,fc_status,deployed_type,deployed_revision,app_code,function_naming_mode,fc_function_name,fc_region,oss_bucket," +
      "default_environment_id,default_work_environment_id,multi_environment_enabled_at");
  const mappings = await scan(admin, "app_environment_migrations", "app_id,initial_environment_id,phase", ["app_id"]);
  const environments = await scan(admin, "app_environments", "id,app_id,lifecycle,generation,binding_revision,current_deployment_id");
  const bindings = await scan(admin, "app_environment_bindings", "id,environment_id,generation,purpose,external_id");
  const jobs = await scan(admin, "app_cron_jobs", "id,app_id,enabled", ["id"], "enabled");
  const variables = await scan(admin, "app_env_vars", "app_id,key,is_secret,ciphertext", ["app_id","key"], "is_secret");
  const callers = await scan(admin, "app_api_callers",
    "id,app_id,environment_id,app_environment_id,secret_id,secret_kind,username,credential_revision,deployed_attempt_id,deployed_revision,deployed_app_revision");
  const secrets: SecretRow[] = await scan(admin, "app_secrets",
    "id,app_id,app_environment_id,kind,ciphertext,encryption_version,credential_revision,revoked_at");

  // This identifier is only for detecting inventory changes under the manual
  // gate's table locks. It cannot certify FC state or authorize a later switch.
  const hashes: string[] = [];
  const record = (...fields: unknown[]) => hashes.push(digest(fields.join("|")));
  const fixed = new Map(mappings.map(m => [m.app_id,m]));
  const targets = new Map(environments.map(e => [e.id,e]));
  check(apps.length === fixed.size && apps.length === targets.size);
  for (const b of bindings) {
    check(targets.has(b.environment_id));
    record("b",b.id,b.environment_id,b.generation,b.purpose,b.external_id);
  }
  for (const e of environments) record("e",e.app_id,e.id,e.generation,e.binding_revision,e.current_deployment_id);
  for (const j of jobs) {
    check(j.enabled && fixed.has(j.app_id));
    record("j",j.id,j.app_id);
  }
  for (const v of variables) {
    check(v.is_secret && fixed.has(v.app_id));
    open("env:" + v.key, v.ciphertext, env);
    record("v",v.app_id,v.key,digest(v.ciphertext));
  }
  const byId = new Map(secrets.map(row => [row.id,row]));
  const callerKinds = new Set<string>();
  for (const c of callers) {
    const s = byId.get(c.secret_id);
    check(s && s.app_id === c.app_id && s.app_environment_id === c.app_environment_id &&
      c.secret_kind === s.kind && c.credential_revision === s.credential_revision &&
      c.username === "app-" + c.id && s.kind === callerCredentialKind(c.environment_id,c.app_id));
    if (c.deployed_revision === null) check(c.deployed_app_revision === null && c.deployed_attempt_id === null);
    else check(c.deployed_revision === s.credential_revision && c.deployed_app_revision && c.deployed_attempt_id);
    callerKinds.add(s.kind);
    record("c",c.id,c.app_id,c.environment_id,c.secret_id,c.username,c.deployed_attempt_id,
      c.deployed_revision,c.deployed_app_revision);
  }
  const byApp = new Map<string,Map<string, SecretRow>>();
  for (const row of secrets) {
    const appId = row.app_id, kind = row.kind;
    check(fixed.has(appId) && row.encryption_version === 1 && row.credential_revision === 1 &&
      (applicationKind(kind) || kind === "database_password" || tokens.some(t => t[1] === kind) || callerKinds.has(kind)));
    const scoped = byApp.get(appId) ?? new Map<string,SecretRow>();
    check(!scoped.has(kind));
    scoped.set(kind,row);
    byApp.set(appId,scoped);
    record("s",row.id,appId,row.app_environment_id,kind,digest(row.ciphertext));
  }

  let serving = 0;
  for (const app of apps) {
    const appId = app.id, mapping = fixed.get(appId);
    const environmentId = mapping?.initial_environment_id, e = targets.get(environmentId);
    check(mapping?.phase === "active" && e?.app_id === appId && e.lifecycle === "active" &&
      app.multi_environment_enabled_at === null && app.default_environment_id === environmentId &&
      app.default_work_environment_id === environmentId);
    record("a",appId,app.org_id,app.slug,app.infra_profile,app.fc_status,app.deployed_type,
      app.app_code,app.function_naming_mode,app.fc_function_name,app.fc_region,app.oss_bucket,app.deployed_revision);
    const values = new Map<string,string>();
    for (const [kind,row] of byApp.get(appId) ?? []) {
      const appEnvironmentId = applicationKind(kind) ? null : environmentId;
      const value = openScoped({ appId, appEnvironmentId, kind },row,env);
      check(value);
      if (callerKinds.has(kind)) check(/^[A-Za-z0-9_-]{43}$/.test(value) && Buffer.from(value,"base64url").toString("base64url") === value);
      values.set(kind,value);
    }
    const resources = await resourceTarget({ appId, environmentId, mode: "active" },null,admin,env,app);
    check(resources.generation === e.generation && resources.currentDeploymentId === e.current_deployment_id);
    const active = callers.filter(c => c.app_id === appId && c.deployed_revision !== null);
    const caller = active[0];
    check(active.length <= 1 && (!caller ||
      (app.fc_status === "live" && caller.deployed_app_revision === app.deployed_revision)));
    let username: unknown, password: unknown;
    const runtime = await readBoundRuntime(admin, resources, async (...params) => {
      const raw = await read(...params);
      const vars = (raw?.body ?? raw)?.environmentVariables;
      username = vars?.TEAMCLU_INTERNAL_API_USERNAME;
      password = vars?.TEAMCLU_INTERNAL_API_PASSWORD;
      return raw;
    }, { exists, caller: caller && {
      id: caller.id, gatewayId: caller.environment_id, attemptId: caller.deployed_attempt_id,
      revision: caller.deployed_revision, appRevision: caller.deployed_app_revision,
      ciphertextHash: digest(byId.get(caller.secret_id).ciphertext),
    } });
    check(runtime || app.fc_status !== "live");
    if (runtime) serving++;
    if (caller || username !== undefined || password !== undefined) {
      check(caller && caller.username === username && typeof password === "string" &&
        constantTimeEquals(values.get(caller.secret_kind), password));
    }
    for (const [key,kind] of tokens) {
      const deployed = runtime?.[key], saved = values.get(kind);
      if (deployed !== undefined || (runtime && saved) || (kind === "cron_signing_key" && jobs.some(j => j.app_id === appId))) {
        check(saved && deployed && constantTimeEquals(saved,deployed));
      }
    }
    if (runtime && (runtime.DATABASE_URL || needsDatabase(app.deployed_type ?? "data_app"))) {
      await verifyServingDatabase({ admin,resources,runtime,appId,orgId: app.org_id,slug: app.slug,
        deployedType: app.deployed_type, env: infraEnv(resources.infraProfile,env) });
    }
  }
  check(!await secretModeEnabled(admin));
  return { apps: apps.length, serving, jobs: jobs.length, secrets: secrets.length, variables: variables.length,
    checkId: digest("a2-v1|" + hashes.sort().join("")) };
}

export async function preflight(admin: Admin, read: Read, env = process.env, exists = appFunctionExists) {
  try { return await audit(admin,read,env,exists); }
  catch { throw Error("secret_preflight_failed"); }
}

export function runPreflight(fetchImpl?: typeof fetch) {
  return preflight(createServiceRoleClient(fetchImpl), readAppFunction);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await runPreflight()));
  } catch {
    console.error("secret_preflight_failed");
    process.exitCode = 1;
  }
}
