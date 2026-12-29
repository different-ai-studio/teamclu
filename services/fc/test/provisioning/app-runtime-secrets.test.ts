import assert from "node:assert/strict";
import test from "node:test";
import { installOriginEnv } from "../fixtures/apps-origin-auth/config.js";
import { finalizeDeploy } from "../../src/lib/provisioning/app-deploy.js";
import { appConnectionString } from "../../src/lib/provisioning/app-postgres.js";
import { ensureSecret } from "../../src/lib/provisioning/environment-secrets.js";
import { appsSupabase } from "../fixtures/apps-repository.js";
import { makeAppMainSessionRepo } from "../../src/lib/teamclu-apps/main-session-repo.js";
import { loadAppCronSigningKey } from "../../src/lib/app-cron-signing.js";
import { seal, putAppSecretSupabase } from "../../src/lib/provisioning/app-secrets.js";
import { resolveRuntimeSecrets } from "../../src/lib/provisioning/app-runtime-secrets.js";

process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

const initialEntry = {data:{id:"a", initial_environment_id:"e", app_environment_id:"e", session_version:"0", multi:false}, error:null};
function fixture() {
  const state = {
    app_secret_mode: [{ singleton: true, enabled: true }],
    app_environment_migrations: [{ app_id: "a", phase: "active", initial_environment_id: "e" }],
    app_environments: ["e", "other"].map(id => ({ id, app_id: "a", lifecycle: "active" })),
    app_secrets: [] as any[],
  };
  const admin = appsSupabase({ sharedState: state });
  const ctx = { admin, appId: "a", appEnvironmentId: "e", runtime: null, storage: true, action: true,
    checkFence: async () => {} };
  return { ctx, state, rows: state.app_secrets };
}

test("same release reuses independent identities and checks them again before FC", async () => {
  const { ctx, rows } = fixture();
  const first = await resolveRuntimeSecrets(ctx);
  assert.equal(new Set(Object.values(first.values)).size, 3);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(r => r.encryption_version === 2 && r.app_environment_id === "e"));
  const next = await resolveRuntimeSecrets({ ...ctx, runtime: first.values });
  assert.ok(JSON.stringify(first.values) === JSON.stringify(next.values));
  assert.equal(rows.length, 3);
  await next.verify(first.values);
  rows[0].revoked_at = "now";
  await assert.rejects(next.verify(first.values));
  await assert.rejects(resolveRuntimeSecrets(ctx));
  assert.equal(rows.length, 3);
});

test("disabled capabilities do not allocate, and another environment cannot take over", async () => {
  const { ctx, rows } = fixture();
  await assert.rejects(resolveRuntimeSecrets({ ...ctx, appEnvironmentId: "other" }));
  assert.equal(rows.length, 0);
  const deployed = await resolveRuntimeSecrets({ ...ctx, storage: false, action: false });
  assert.deepEqual(Object.keys(deployed.values), ["TEAMCLU_CRON_SIGNING_KEY"]);
  assert.deepEqual(rows.map(r => r.kind), ["cron_signing_key"]);
  await assert.rejects(deployed.verify({ ...deployed.values, TEAMCLU_ACTION_TOKEN: "extra" }));
});

test("in-service identities cannot be recreated from FC, overwritten or silently dropped", async () => {
  for (const key of ["TEAMCLU_ACTION_TOKEN", "TEAMCLU_STORAGE_TOKEN", "TEAMCLU_CRON_SIGNING_KEY"]) {
    const { ctx, rows } = fixture();
    await assert.rejects(resolveRuntimeSecrets({ ...ctx, runtime: { [key]: "already-serving" } }));
    assert.equal(rows.length, 0);
    const first = await resolveRuntimeSecrets(ctx);
    await assert.rejects(resolveRuntimeSecrets({ ...ctx, runtime: { ...first.values, [key]: "conflict" } }));
    await assert.rejects(resolveRuntimeSecrets({ ...ctx, runtime: first.values, storage: false, action: false }));
    await first.verify(first.values);
  }
});

test("A1 Action submit and query authenticate only the initial environment, including V1", async () => {
  const { ctx, rows } = fixture();
  const calls: string[] = [];
  ctx.admin.rpc = async (name) => {
    if (name === "runtime_entry") return initialEntry;
    calls.push(name);
    return { data: { outcome: "created", action: { id: "1", status: "queued" } }, error: null };
  };
  const repo = makeAppMainSessionRepo({ supabase: ctx.admin });
  rows.push({ id: "s", app_id: "a", app_environment_id: "e", kind: "action_token", encryption_version: 1,
    credential_revision: 1, revoked_at: null, ciphertext: seal("action_token", "old") });
  const result = await resolveRuntimeSecrets({ ...ctx, runtime: { TEAMCLU_ACTION_TOKEN: "old" } });
  assert.ok(result.values.TEAMCLU_ACTION_TOKEN === "old");
  assert.ok(await loadAppCronSigningKey(ctx.admin, "a") === result.values.TEAMCLU_CRON_SIGNING_KEY);
  const post = () => repo.postAppServerAction("a", "old", { name: "test", clientId: "1" });
  const get = () => repo.getAppServerAction("a", "old", "1");
  await post();
  await get();
  rows[0].revoked_at = "now";
  await assert.rejects(post());
  await assert.rejects(get());
  assert.deepEqual(calls, ["post_app_server_action", "get_app_server_action"]);
});

test("legacy token upsert keeps the binding and cannot revive a revoked token", async () => {
  const { ctx, state, rows } = fixture();
  state.app_secret_mode[0].enabled = false;
  rows.push({ id: "s", app_id: "a", app_environment_id: "e", kind: "storage_token", encryption_version: 1,
    credential_revision: 1, revoked_at: null, ciphertext: seal("storage_token", "old") });
  const write = () => putAppSecretSupabase(ctx.admin, "a", "storage_token", "new");
  await write();
  assert.equal(rows[0].app_environment_id, "e");
  rows[0].revoked_at = "now";
  await assert.rejects(write());
  assert.equal(rows[0].revoked_at, "now");
});

test("A2 Action never authenticates an inactive environment or an unknown App", async () => {
  const { ctx, state } = fixture();
  const { values } = await resolveRuntimeSecrets(ctx);
  let calls = 0;
  ctx.admin.rpc = async (name) => {
    if (name === "runtime_entry") return initialEntry;
    calls++;
    return { data: { outcome: "created" }, error: null };
  };
  const repo = makeAppMainSessionRepo({ supabase: ctx.admin });
  const get = (appId: string) => repo.getAppServerAction(appId, values.TEAMCLU_ACTION_TOKEN, "1");
  await get("a");
  Object.assign(state.app_environments[0], { lifecycle: "disabled" });
  await assert.rejects(get("a"), { statusCode: 401 });
  await assert.rejects(get("other"), { statusCode: 401 });
  assert.equal(calls, 1);
});

test("database revocation during migrations and a replaced DATABASE_URL stop before FC", async t => {
  t.after(installOriginEnv());
  const appId = "3f1c9a2e-0000-4000-8000-000000000abc";
  for (const reason of ["valid", "revoked", "replaced"]) {
    const { ctx, rows, state } = fixture();
    ctx.appId = appId;
    state.app_environment_migrations[0].app_id = appId;
    state.app_environments[0].app_id = appId;
    const password = await ensureSecret(ctx.admin, { appId, appEnvironmentId: "e", kind: "database_password" }, () => "stable");
    const db = { database: "db", role: "app_role", schema: "app_demo" };
    const env = { APPS_DB_ADMIN_URL: "postgres://host/postgres", APPS_DB_APP_URL: "postgres://private/db" };
    const resolved = await resolveRuntimeSecrets({ ...ctx, storage: false, action: false, database: { ...db, password, env } });
    let calls = 0;
    let migrated = false;
    const result = finalizeDeploy({
      env, joinsPrivateNetwork: () => true,
      runMigrations: async () => {
        migrated = true;
        if (reason === "revoked") rows[0].revoked_at = "now";
        return { applied: [] };
      },
      provisionDb: async () => ({ ...db, connectionString: appConnectionString(
        reason === "replaced" ? "postgres://host/other" : "postgres://host/db", db.role, db.schema, password) }),
      fcOps: {
        ensureFunction: async () => { calls++; },
        ensureHttpTrigger: async () => ({ internetUrlDisabled: true as const }),
        ensureCustomDomain: async (_, domain) => "http://" + domain,
      },
    }, { appId, slug: "demo", orgId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", appType: "data_app",
      fcFunctionName: "tc-app-" + appId, ossObjectName: "apps/a/code.zip", databasePassword: password,
      cronSigningEnv: resolved.values, verifyRuntimeSecrets: resolved.verify,
      migrations: [{ name: "0001_init.sql", sql: "select 1" }] });
    if (reason === "valid") await result;
    else await assert.rejects(result);
    assert.ok(migrated);
    assert.equal(calls, reason === "valid" ? 1 : 0);
  }
});
