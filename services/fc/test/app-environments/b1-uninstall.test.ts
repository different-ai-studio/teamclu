import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";
import { pgNames } from "../../src/lib/provisioning/pg-name.js";
import { databaseReservation } from "../../src/lib/app-environments/resources.js";
import { appSqlWorkbenchConfig, workbenchPassword } from "../../src/lib/provisioning/app-sql-reader-config.js";
import { runAppMigrations } from "../../src/lib/provisioning/app-migrations.js";
import { activateEnvironmentLogin } from "../../src/lib/app-environments/uninstall.js";
import { resolveDatabasePassword } from "../../src/lib/provisioning/app-database-secret.js";
import { provisionAppPostgres } from "../../src/lib/provisioning/app-postgres.js";
import { runAppUndeployTick, makeUndeployStore } from "../../src/lib/app-undeploy-runner.js";

const appId = randomUUID(), initial = randomUUID(), environmentId = randomUUID(), orgId = randomUUID();
const operationId = randomUUID(), generation = "9007199254740993";
const fence = { appId, environmentId, operationId, generation, token: null, attemptId: null };
const code = "e-k7m2q9vx4n8p";
function setup(t: any) {
  const saved = { ...process.env };
  Object.assign(process.env, { ALIYUN_ACCOUNT_ID: "123", APPS_REGION: "cn-hangzhou", APPS_OSS_BUCKET: "archive" });
  t.after(() => { process.env = saved; });
}

test("explicit environment admin schedules only the selected deployment", async t => {
  setup(t);
  const state = {
    apps: [{ id: appId, team_id: "team-1", created_by_actor_id: "actor-app-1", name: "test", slug: "test", app_code: "a-k7m2q9vx4n8p",
      default_environment_id: initial, default_work_environment_id: initial, multi_environment_enabled_at: "2026-01-01" }],
    app_environments: [initial, environmentId].map(id => ({ id, app_id: appId })),
    app_environment_migrations: [{ app_id: appId, initial_environment_id: initial, phase: "active" }],
  };
  const db = appsSupabase({ sharedState: state });
  const rpc = db.rpc.bind(db);
  let started = false;
  const operation = { id: operationId, appId, status: "pending" };
  db.rpc = async (name: string, args: any) => {
    if (name === "read_app_environment_resources") return { data: { app: { id: appId, org_id: orgId, slug: "test",
      app_code: "a-k7m2q9vx4n8p", infra_profile: null, function_naming_mode: "environment_code", fc_function_name: code,
      fc_region: "cn-hangzhou" }, environmentId, code, initial: false, generation, currentDeploymentId: null, bindings: [] } };
    if (name !== "environment_operation") return rpc(name, args);
    assert.equal(args.p_environment, environmentId);
    assert.equal(args.p_user, "user-app-1");
    if (args.p_action === "read") return { data: { revision: "v", projection: { environment_code: code,
      fc_status: started ? "uninstalling" : "live", undeploy_operation: started ? operation : null } } };
    assert.equal(args.p_action, "begin");
    assert.equal(args.p_input.kind, "undeploy");
    assert.equal(args.p_input.expectedRevision, "v");
    started = true;
    return { data: fence };
  };
  const repo = { ...appsRepo(db).withAppEnvironment(environmentId),
    resolveAppCallerPermissionForApp: async () => ({ level: "read", inherited: false, callerUserId: "user-app-1" }) };
  const response = await repo.undeployApp(appId);
  assert.equal(response?.operation.id, operationId);
  assert.equal(response?.app.teamId, "team-1");
  assert.equal(response?.app.fcStatus, "uninstalling");
  assert.equal((await repo.undeployApp(appId))?.operation.id, operationId);
  assert.ok(started);
  const api = new Hono();
  registerApps(createHonoRouterAdapter(api, { createRepository: () => repo, createAuthRepository: () => ({}) }));
  const result = await api.request("/v1/apps/" + appId + "/undeploy?appEnvironmentId=" + environmentId, {
    method: "POST", headers: { authorization: "Bearer fixture" },
  });
  assert.equal(result.status, 202);
  assert.equal((await result.json() as { operation: { id: string } }).operation.id, operationId);
});

test("worker resumes completed steps and keeps shared OAuth, artifacts and sibling resources", async t => {
  setup(t);
  const app = { id: appId, org_id: orgId, slug: "demo", app_code: "a-k7m2q9vx4n8p",
    infra_profile: null, function_naming_mode: "environment_code", fc_function_name: code, fc_region: "cn-hangzhou" };
  const resources = { app, environmentId, code, initial: false, generation, currentDeploymentId: randomUUID(),
    bindings: [["function_address", code], ["function", "target-id"], ["trigger", "trigger-id"]].map(([purpose, external_id]) => ({
      purpose, external_id, evidence: { functionName: code }, account_id: "123", region: "cn-hangzhou", infra_profile: null,
      is_exclusive: true, subpath: "", generation: "1", resource_locator: purpose + ":" + external_id })) };
  const calls: string[] = [];
  const db = appsSupabase({ sharedState: { app_lifecycle_operations: [] } });
  db.rpc = async (name: string, args: any) => {
    if (name === "environment_maintenance") return { data: args.p_action === "uninstall" ? [fence] : [] };
    if (name === "read_fc_mode") return { data: "legacy" };
    if (name !== "environment_uninstall") return { data: [], error: null };
    if (args.p_action === "claim") return { data: { lease: { ...fence, owner: randomUUID() }, resources,
      steps: { httpTrigger: { status: "succeeded" }, originDomain: { status: "succeeded" } } } };
    assert.equal(args.p_input.generation, generation);
    calls.push(args.p_action + ":" + (args.p_input.step ?? ""));
    return { data: true };
  };
  const deleted: string[] = [];
  const deps = { verifyRemoval: async () => !deleted.includes(code), deleteHttpTrigger: async () => assert.fail(),
    deleteFunction: async (name: string) => { deleted.push(name); },
    deleteChildren: async (_r: unknown, step: string) => { deleted.push(step); },
    deleteStagedArchives: async () => assert.fail(), disableOAuthClient: async () => assert.fail() };
  const result = await runAppUndeployTick({ store: makeUndeployStore(db), deps });
  assert.equal(result.processed, 1);
  assert.deepEqual(deleted, ["aliases","versions",code]);
  assert.deepEqual(calls, ["start:aliases","complete:aliases","start:versions","complete:versions","start:function","complete:function","finish:"]);
  calls.length = 0;
  deleted.length = 0;
  await runAppUndeployTick({ store: makeUndeployStore(db), deps: { ...deps, deleteFunction: async () => {} } });
  assert.equal(calls.at(-1), "unknown:function");
  calls.length = 0;
  await runAppUndeployTick({ store: makeUndeployStore(db), deps: { ...deps, deleteFunction: async () => { throw Error("lost reply"); } } });
  assert.equal(calls.at(-1), "unknown:function");
  calls.length = 0;
  await runAppUndeployTick({ store: makeUndeployStore(db), deps: { ...deps, deleteFunction: async () => {
    throw Object.assign(Error(), { statusCode: 403, code: "AccessDenied" });
  } } });
  assert.equal(calls.at(-1), "failed:function");
  const { deleteChildren } = await import("../../src/lib/app-platform/aliyun/inventory.js");
  for (const beforeWrite of [true,false]) {
    calls.length = 0;
    const client: any = {
      async getFunction() { return { body: { functionId: "target-id", functionName: code, functionArn: "acs:fc:cn-hangzhou:123:functions/" + code } }; },
      async listAliases() {
        if (beforeWrite) throw Error("failed read");
        return { body: { aliases: [{ aliasName: "old" }] } };
      },
      async deleteAlias() { throw Error("lost reply"); },
    };
    await runAppUndeployTick({ store: makeUndeployStore(db), deps: { ...deps, deleteChildren: (...args) => deleteChildren(client, ...args) } });
    assert.equal(calls.at(-1), beforeWrite ? "failed:aliases" : "unknown:aliases");
  }
});

const adminUrl = process.env.TEST_APP_ROLE_RETIREMENT_PG_URL;
test("suspension drains just this login, verified reinstallation restores the same schema", { skip: !adminUrl }, async t => {
  setup(t);
  const { suspendEnvironmentRoles, resumeEnvironmentRoles } = await import("../../src/lib/provisioning/app-database-retirement.js");
  const target = { orgId, appId, slug: "sample" };
  const profile = { APPS_DB_ADMIN_URL: adminUrl, APPS_DB_APP_URL: adminUrl, APPS_SQL_WORKBENCH_LOGGING_VERIFIED: "1",
    APPS_SQL_WORKBENCH_CONTROL_URL: adminUrl, APPS_SQL_WORKBENCH_COORDINATION_KEY: "test", APPS_SQL_WORKBENCH_READER_KEY: "7".repeat(64), APPS_RDS_INSTANCE_ID: "db", ALIYUN_ACCOUNT_ID: "123", APPS_REGION: "cn-hangzhou" };
  Object.assign(process.env, profile);
  const names = pgNames(target, environmentId);
  const resources = { ...target, ...names, environmentId, functionNamingMode: "environment_code" as const,
    databasePin: databaseReservation(names, null, profile) };
  const selected = { ...target, resources };
  const main = await provisionAppPostgres(adminUrl!, { ...target, password: "original" });
  const previousReader = "a".repeat(43);
  const other = await provisionAppPostgres(adminUrl!, { ...selected, password: "oldpassword", workbenchReaderPassword: previousReader });
  const a = postgres(main.connectionString), b = postgres(other.connectionString);
  const old = postgres(other.connectionString);

  const readerUrl = new URL(other.connectionString);
  readerUrl.username = names.reader;
  readerUrl.password = previousReader;
  const reader = postgres(readerUrl.toString());
  try {

    await reader`select 1`;
    await b`create table items(id int)`;
    await b`insert into items values(1)`;
    await suspendEnvironmentRoles(selected, profile, operationId);
    await suspendEnvironmentRoles(selected, profile, operationId);
    await assert.rejects(b`select * from items`);
    await assert.rejects(old`select 1`);
    await assert.rejects(reader`select 1`);
    await a`select 1`;
    await assert.rejects(resumeEnvironmentRoles(selected, profile, randomUUID(), "replacement"));
    process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    const deploy = { ...fence, operationId: randomUUID(), attemptId: randomUUID(), token: "new" };
    const admin = appsSupabase({});
    let credential: any;
    admin.rpc = async (name: string, args: any) => {
      assert.deepEqual(args.p_fence ?? args.p_input, deploy);
      if (name === "environment_uninstall") return { data: operationId };
      assert.equal(name,"environment_runtime_secret");
      credential ??= args.p_candidate && { ...args.p_candidate, app_id: appId, app_environment_id: environmentId,
        encryption_version: 2, credential_revision: 1, kind: "database_password", revoked_at: null };
      return { data: credential };
    };
    const context = { ...selected, admin, env: profile, runtime: null, deployedType: null,
      checkFence: async () => {}, fence: deploy, resources: { ...resources, generation, currentDeploymentId: null,
        account: "123", region: profile.APPS_REGION, infraProfile: null, initial: false, functionId: null,
        functionName: code, environmentCode: code, filePrefix: "", fileBucket: "", artifactBucket: "",
        artifactPrefix: "", artifactKey: null, bindings: [] } };
    const password = await resolveDatabasePassword(context);
    assert.equal(await resolveDatabasePassword(context), password);
    await runAppMigrations(adminUrl!, { ...selected, resources: context.resources, databasePassword: password,
      migrations: [{ name: "0001.sql", sql: "insert into items values(2)" }] });
    assert.notEqual(password, "oldpassword");
    const fresh = postgres(other.connectionString.replace("oldpassword",password));
    const activated = { ...resources, initial: false, readerRevision: deploy.operationId };
    readerUrl.password = workbenchPassword(appSqlWorkbenchConfig(profile), { ...target, resources: activated })!;
    const freshReader = postgres(readerUrl.toString());
    const make = (purpose: string, external_id: string) => ({
      purpose, external_id, evidence: { functionName: code, readerRevision: deploy.operationId, version: resources.databasePin.endpoints },
      account_id: "123", region: "cn-hangzhou", infra_profile: null, is_exclusive: true, subpath: "", generation,
      resource_locator: purpose + ":" + external_id,
    });
    let lost = true;
    admin.rpc = async (_name: string, args: any) => {
      if (args.p_action === "activated") {
        if (lost) { lost = false; throw Error("lost reply"); }
        return { data: true };
      }
      assert.equal(args.p_action, "activate");
      return { data: { credential, restore: operationId, resources: {
        app: { id: appId, org_id: orgId, slug: target.slug, app_code: "a-k7m2q9vx4n8p", infra_profile: null,
          function_naming_mode: "environment_code", fc_function_name: code, fc_region: "cn-hangzhou" },
        environmentId, initial: false, generation, code, currentDeploymentId: null,
        bindings: [make("function_address", code),make("function", "target-id"),make("trigger","trigger-id"),
          make("role","db/"+names.role), make("role","db/"+names.reader)],
      } } };
    };
    try {
      await assert.rejects(fresh`select 1`);
      await assert.rejects(reader`select 1`);
      await assert.rejects(activateEnvironmentLogin(admin, deploy), /lost reply/);
      await activateEnvironmentLogin(admin, deploy);
      assert.equal((await fresh`select id from items order by id`).length, 2);
      await freshReader`select 1`;
      await assert.rejects(reader`select 1`);
      await assert.rejects(old`select 1`);
      await suspendEnvironmentRoles(selected, profile, randomUUID());
      await assert.rejects(activateEnvironmentLogin(admin, deploy));
    } finally { await Promise.all([fresh.end(),freshReader.end()]); }
  } finally { await Promise.all([a.end(), b.end(), old.end(), reader.end()]); }
});

test("Aliyun cleanup refuses replaced functions before deleting any alias or version", async () => {
  const { deleteChildren } = await import("../../src/lib/app-platform/aliyun/inventory.js");
  const r = { appId, environmentId, functionId: "bound", account: "123", region: "cn-hangzhou", functionName: code,
    bindings: [{ purpose: "function", external_id: "bound", is_exclusive: true }] } as any;
  const body = { functionId: "bound", functionName: code, functionArn: "acs:fc:cn-hangzhou:123:functions/" + code,
    environmentVariables: { TEAMCLU_APP_ID: appId, TEAMCLU_APP_ENVIRONMENT_ID: environmentId } };
  const removed: string[] = [];
  let substituted = true;
  const client: any = {
    async getFunction() { return { body }; },
    async listAliases() {
      if (substituted) body.functionId = "foreign";
      return { body: { aliases: removed.length ? [] : [{ aliasName: "old" }] } };
    },
    async listFunctionVersions() { return { body: { versions: removed.length === 2 ? [] : [{ versionId: "7" }] } }; },
    async deleteAlias(name: string, id: string) { removed.push(name + ":" + id); },
    async deleteFunctionVersion(name: string, id: string) { removed.push(name + ":" + id); },
  };
  const signal = new AbortController().signal;
  await assert.rejects(deleteChildren(client, r, "aliases", signal));
  assert.deepEqual(removed, []);
  substituted = false;
  body.functionId = "bound";
  await deleteChildren(client, r, "aliases", signal);
  await deleteChildren(client, r, "versions", signal);
  assert.deepEqual(removed, [code + ":old", code + ":7"]);
});


test("B1 verifies the deployment's pinned HTTP trigger ID even on a same-name replacement", async () => {
  const { verifyRemoval } = await import("../../src/lib/app-platform/aliyun/inventory.js");
  const r: any = { appId, environmentId, generation, functionId: "bound", account: "123", region: "cn-hangzhou", functionName: code, bindings: [] };
  const client: any = {
    async getFunction() { return { body: { functionId: "bound", functionName: code, functionArn: "acs:fc:cn-hangzhou:123:functions/" + code } }; },
    async getTrigger() { return { body: { triggerName: "http", triggerType: "http", triggerId: "new" } }; },
  };
  await assert.rejects(verifyRemoval(client, r, "httpTrigger", code));
  r.bindings.push({ purpose: "trigger", external_id: "old", is_exclusive: true });
  await assert.rejects(verifyRemoval(client, r, "httpTrigger", code));
  r.bindings[0].external_id = "new";
  assert.ok(await verifyRemoval(client, r, "httpTrigger", code));
});

for (const mode of ["missing-key", "manual", "absent"]) {
  test("reader preflight preserves credentials and ownership: " + mode, { skip: !adminUrl }, async () => {
    const { suspendEnvironmentRoles, resumeEnvironmentRoles, checkEnvironmentSuspension } =
      await import("../../src/lib/provisioning/app-database-retirement.js");
    const profile = { APPS_DB_ADMIN_URL: adminUrl, APPS_DB_APP_URL: adminUrl, APPS_RDS_INSTANCE_ID: "db",
      ALIYUN_ACCOUNT_ID: "123", APPS_REGION: "cn-hangzhou", APPS_SQL_WORKBENCH_LOGGING_VERIFIED: "1",
      APPS_SQL_WORKBENCH_CONTROL_URL: adminUrl, APPS_SQL_WORKBENCH_COORDINATION_KEY: "fixture",
      APPS_SQL_WORKBENCH_READER_KEY: mode === "manual" ? "7".repeat(64) : undefined };
    const envId = randomUUID();
    const target = { orgId, appId, slug: "sample" };
    const names = pgNames(target, envId);
    const resources = { ...target, ...names, environmentId: envId, functionNamingMode: "environment_code" as const,
      databasePin: databaseReservation(names, null, profile) };
    const selected = { ...target, resources };
    const pw = "z".repeat(43);
    const conn = await provisionAppPostgres(adminUrl!, { ...selected, password: "retained",
      workbenchReaderPassword: mode === "absent" ? undefined : pw });
    const sql = postgres(adminUrl!);
    const readerUrl = new URL(conn.connectionString);
    readerUrl.username = names.reader;
    readerUrl.password = pw;
    const app = postgres(conn.connectionString), reader = postgres(readerUrl.toString());
    try {
      if (mode === "manual") await sql.unsafe(`comment on role ${names.reader} is 'owned-by-operator'`);
      if (mode === "absent") {
        await checkEnvironmentSuspension(selected, profile);
        await suspendEnvironmentRoles(selected, profile, operationId);
        await resumeEnvironmentRoles(selected, profile, operationId, "rotated");
        assert.equal((await sql`select * from pg_roles where rolname=${names.reader}`).length, 0);
        return;
      }
      await assert.rejects(suspendEnvironmentRoles(selected, profile, operationId), { code: "app_database_retirement_conflict" });
      await assert.rejects(checkEnvironmentSuspension(selected, profile), { code: "app_database_retirement_conflict" });
      await app`select 1`;
      await reader`select 1`;
      const [{ tag }] = await sql`select shobj_description(oid,'pg_authid') as tag from pg_roles where rolname=${names.reader}`;
      assert.equal(tag, mode === "manual" ? "owned-by-operator" : "teamclu-app-sql-v1:" + orgId);
    } finally { await Promise.all([sql.end(), app.end(), reader.end()]); }
  });
}
