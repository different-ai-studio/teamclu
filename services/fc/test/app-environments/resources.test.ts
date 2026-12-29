import test from "node:test";
import assert from "node:assert/strict";
import { provisionAppPostgres } from "../../src/lib/provisioning/app-postgres.js";
import { runAppQuery } from "../../src/lib/provisioning/app-data-db.js";
import { CopyStore } from "../../src/lib/app-copy/store.js";
import { finalizeDeploy } from "../../src/lib/provisioning/app-deploy.js";
import { ORIGIN_CONFIG, installOriginEnv } from "../fixtures/apps-origin-auth/config.js";
import { databaseReservation, resourceTarget } from "../../src/lib/app-environments/resources.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";

const appId = "badcafe0-1111-2222-3333-444444444444";
const environmentId = "badcafe0-2222-3333-4444-555555555555";
const deploymentId = "badcafe0-3333-4444-5555-666666666666";
const orgId = "badcafe0-4444-5555-6666-777777777777";
const target = { appId, environmentId, mode: "active" } as const;
const env = { ALIYUN_ACCOUNT_ID: "123", APPS_REGION: "cn-hangzhou", APPS_OSS_BUCKET: "archive", APPS_RDS_INSTANCE_ID: "db", APPS_DB_ADMIN_URL: "postgres://host/postgres" };
const code = "e-k7m2q9vx4n8p";
const originalName = "original_fn";
const row = { id: appId, slug: "managed", app_code: "a-k7m2q9vx4n8p", org_id: orgId, function_naming_mode: "environment_code",
  infra_profile: null, fc_function_name: null, fc_region: null, oss_bucket: null };
const snapshot = { app: row, environmentId, code, generation: 1, currentDeploymentId: null, bindings: [] };
const binding = { purpose: "function", external_id: "fn1", resource_locator: "function:fn1", subpath: "", account_id: "123",
  region: env.APPS_REGION, infra_profile: null, generation: 0, evidence: { functionName: originalName } };
const address = (name: string) => ({ ...binding, purpose: "function_address", is_exclusive: true, external_id: name, resource_locator: "function_address:" + name });
const old = { ...snapshot, app: { ...row, function_naming_mode: "legacy", fc_function_name: originalName },
  currentDeploymentId: deploymentId, bindings: [binding, address(originalName)] };
function db(data: unknown) {
  return { async rpc(name: string, args: unknown) {
    assert.equal(name, "read_app_environment_resources");
    assert.deepEqual(args, { p_app: appId, p_environment: environmentId });
    return { data, error: null };
  }};
}

test("a1_resources new allocation uses full environment identity, keeps org and no implicit archive", async () => {
  const next = await resourceTarget(target, deploymentId, db(snapshot), env);
  assert.equal(next.functionName, code);
  assert.equal(next.functionId, null);
  assert.equal(next.schema, "env_" + environmentId.replaceAll("-", ""));
  assert.equal(next.role, next.schema);
  assert.equal(next.reader, "env_sql_" + environmentId.replaceAll("-", ""));
  assert.equal(next.database, "tc_org_" + orgId.replaceAll("-", ""));
  assert.equal(next.filePrefix, "env-files/" + environmentId + "/");
  assert.equal(next.artifactKey, "env-deployments/" + environmentId + "/" + deploymentId + "/code.zip");
  assert.equal((await resourceTarget(target, null, db(snapshot), env)).artifactKey, null);
});

test("a1_resources migrated identities keep exact names and original references", async () => {
  for (const [mode, name] of [["legacy", originalName], ["app_code", row.app_code]]) {
    const data = { ...old, app: { ...old.app, function_naming_mode: mode, fc_function_name: name },
      bindings: [address(name), { ...binding, evidence: { functionName: name } }] };
    const r = await resourceTarget(target, deploymentId, db(data), { ...env, APPS_INFRA_ORG_PROFILES: JSON.stringify({ [orgId]: "other" }) });
    assert.equal(r.infraProfile, null);
    assert.equal(r.functionName, name);
    assert.equal(r.functionId, "fn1");
    assert.equal(r.role, "app_" + appId.replaceAll("-", "_"));
    assert.equal(r.filePrefix, "app-files/" + appId + "/");
    assert.equal(r.artifactKey, "apps/" + appId + "/deploys/" + deploymentId + "/code.zip");
  }
});

test("a1_resources rejects missing, stale and conflicting ownership without fallback", async () => {
  for (const data of [null, { ...old, environmentId: appId }, { ...old, bindings: [] }, { ...old, bindings: [binding] },
    { ...old, bindings: [binding, binding] }, ...[{ generation: 2 }, { account_id: "456" }, { region: "elsewhere" },
      { infra_profile: "other" }, { evidence: { functionName: "other" } }, { resource_locator: "function:other" }]
      .map(change => ({ ...old, bindings: [address(originalName), { ...binding, ...change }] }))]) {
    await assert.rejects(resourceTarget(target, null, db(data), env), { code: "app_environment_unavailable" });
  }
});

test("a1_resources runtime and logs use the same fixed environment despite changed defaults", async t => {
  t.after(installOriginEnv());
  process.env.ALIYUN_ACCOUNT_ID = env.ALIYUN_ACCOUNT_ID;
  process.env.APPS_REGION = env.APPS_REGION;
  delete process.env.APPS_FC_ENDPOINT;
  for (const [mode, name] of [["legacy", originalName], ["app_code", row.app_code], ["environment_code", code]]) {
    const app = { ...row, function_naming_mode: mode, fc_function_name: name, team_id: "team-1", created_by_actor_id: "actor-app-1",
      type: "data_app", fc_endpoint: "http://" + (mode === "legacy" ? "managed-badcafe0" : name) + ".origins.test",
      fc_status: "live", default_environment_id: deploymentId, default_work_environment_id: deploymentId,
      multi_environment_enabled_at: null };
    const state = { apps: [app], app_environments: [{ id: environmentId, app_id: appId }, { id: deploymentId, app_id: appId }],
      app_environment_migrations: [{ app_id: appId, phase: "active", initial_environment_id: environmentId }] };
    const client = appsSupabase({ sharedState: state });
    const rpc = client.rpc.bind(client);
    const data = { ...old, app: { ...row, function_naming_mode: mode, fc_function_name: name },
      bindings: [address(name), { ...binding, evidence: { functionName: name } },
        { ...binding, purpose: "log", external_id: "project/store", resource_locator: "log:project/store", subpath: name }] };
    const retired = { ...data, currentDeploymentId: null, bindings: data.bindings.filter(b => b.purpose !== "function") };
    client.rpc = (key, args) => key === "read_app_environment_resources"
      ? db(app.fc_status === "uninstalled" ? retired : data).rpc(key, args) : rpc(key, args);
    let id = "fn1";
    const seen: string[] = [];
    const repo = appsRepo(client, {
      readRuntimeCatalog: async () => ({ sourceStatus: {}, candidates: [] }),
      readAppOriginSecurity: async (a: any) => { assert.equal(a.environment_code, code); },
      readAppFunction: async (fn: string) => {
        assert.equal(fn, name);
        if (!id) throw { code: "FunctionNotFound" };
        return { functionId: id, functionName: name, functionArn: "acs:fc:cn-hangzhou:123:functions/" + name };
      },
      appLogDestination: { project: "project", logstore: "store" },
      appLogs: async ({ functionName }: any) => { seen.push(functionName); return { items: [] }; },
    });
    const resolved = await repo.resolveAppDataTarget(appId, "admin");
    assert.equal(resolved.target.resources.environmentId, environmentId);
    assert.equal(resolved.target.appId, appId);
    assert.equal((await repo.getAppRuntimeInfo(appId)).currentDeployment.functionName, name);
    await repo.getAppLogs(appId);
    id = "replaced";
    await assert.rejects(repo.getAppRuntimeInfo(appId), { code: "app_environment_unavailable" });
    await assert.rejects(repo.getAppLogs(appId), { code: "app_environment_unavailable" });
    app.fc_status = "uninstalled";
    await assert.rejects(repo.getAppLogs(appId), { code: "app_environment_unavailable" });
    assert.deepEqual(seen, [name]);
    id = "";
    await repo.getAppLogs(appId);
    assert.deepEqual(seen, [name, name]);
  }
});

test("a1_resources Aliyun adapter will not adopt a colliding name, recreate a stale binding or update a replacement", async () => {
  const { makeFcOps } = await import("../../src/lib/app-platform/aliyun/fc.js");
  for (const [expected, actual] of [[null, "occupied"], ["fn1", null], ["fn1", "fn2"]]) {
    const client = { async getFunction() {
      if (!actual) throw { statusCode: 404, code: "FunctionNotFound" };
      return { body: { functionId: actual, functionName: code, functionArn: "acs:fc:cn-hangzhou:123:functions/" + code } };
    }};
    const ops = makeFcOps(client as any, { bucket: "bucket", role: "role", region: env.APPS_REGION });
    await assert.rejects(ops.ensureFunction(code, { expectedFunction: { id: expected, account: "123", region: env.APPS_REGION },
      env: {}, ossObjectName: "code.zip" }), { code: "function_binding_conflict" });
  }
});

test("a1_resources mismatched pinned log destination prevents FC creation and update", async () => {
  const { makeFcOps } = await import("../../src/lib/app-platform/aliyun/fc.js");
  const writes: string[] = [];
  for (const id of [null, "fn1"]) {
    const client = {
      async getFunction() {
        if (!id) throw { statusCode: 404, code: "FunctionNotFound" };
        return { body: { functionId: id, functionName: code, functionArn: "acs:fc:cn-hangzhou:123:functions/" + code } };
      },
      async createFunctionWithOptions() { writes.push("create"); },
      async updateFunctionWithOptions() { writes.push("update"); },
    };
    const ops = makeFcOps(client as any, { bucket: "bucket", role: "role", region: env.APPS_REGION,
      logs: () => ({ project: "other", logstore: "store" }) });
    const expectedFunction = { id, account: "123", region: env.APPS_REGION, log: "project/store" };
    await assert.rejects(ops.ensureFunction(code, { expectedFunction, env: {}, ossObjectName: "code.zip",
      declaration: { build: { kind: "node", output: ".output" },
        start: { fcRuntime: "custom.debian10", command: ["node"], args: [], layers: [], port: 9000 } } }),
      { code: "log_binding_conflict" });
  }
  assert.deepEqual(writes, []);
});

test("a1_resources provision and browse the same tenant, reject mismatched identity before connecting", async () => {
  for (const app of [row, { ...row, function_naming_mode: "legacy" }, { ...row, function_naming_mode: "app_code" }]) {
    const resources = await resourceTarget(target, null, db({ ...snapshot, app }), env);
    const input = { appId, orgId, slug: app.slug, resources };
    const queries: string[] = [];
    const connect = (url: string) => {
      queries.push(new URL(url).pathname);
      return Object.assign(async () => [{ exists: 1 }], {
        unsafe: async (sql: string) => { queries.push(sql); },
        end: async () => {},
      }) as any;
    };
    const adminUrl = "postgres://localhost/postgres";
    const conn = await provisionAppPostgres(adminUrl, { ...input, password: "fixture" }, connect);
    assert.equal(conn.schema, resources.schema);
    assert.equal(new URL(conn.connectionString).username, resources.role);
    assert.ok(queries.includes("/" + resources.database));
    assert.ok(queries.includes("create schema if not exists " + resources.schema));
    const before = queries.length;
    for (const bad of [{ orgId: deploymentId }, { appId: deploymentId }, { resources: { ...resources, role: "other" } }]) {
      await assert.rejects(provisionAppPostgres(adminUrl, { ...input, password: "fixture", ...bad }, connect));
    }
    assert.equal(queries.length, before);
    await runAppQuery(input, { adminUrl, readOnly: true, connect: () => ({ begin: async (_opts, fn) =>
      fn({ unsafe: async (sql: string) => { queries.push(sql); return []; } }) }) },
    async (_tx, schema) => { assert.equal(schema, resources.schema); });
    assert.ok(queries.includes("set local role " + resources.role));
  }
});

test("a1_resources Copy source verifies account, role and original environment before capture", async () => {
  const role = "env_" + environmentId.replaceAll("-", "");
  const source = { appId, orgId, environmentId, functionNamingMode: "environment_code", slug: row.slug, infraProfile: null };
  const existing = { ...binding, purpose: "role", evidence: { version: "host:5432/host:5432" }, resource_locator: "role:db/" + role, external_id: "db/" + role, is_exclusive: true };
  const store = new CopyStore({
    from() { throw Error(); },
    async rpc(name, args) {
      if (name === "app_copy_worker_source") return { data: source, error: null };
      if (name === "app_copy_claim") return { data: { id: "job", target_naming_mode: "environment_code",
        target_environment_id: environmentId }, error: null };
      return db({ ...snapshot, bindings: [existing] }).rpc(name, args);
    },
  }, env);
  const job = await store.claim(new Date(), new Date());
  assert.equal(job?.targetNamingMode, "environment_code");
  assert.equal(job?.targetEnvironmentId, environmentId);
  assert.equal((await store.source(appId))?.resources?.role, role);
  existing.is_exclusive = false;
  await assert.rejects(store.source(appId), { code: "app_environment_unavailable" });
  existing.is_exclusive = true;
  existing.account_id = "456";
  await assert.rejects(store.source(appId), { code: "app_environment_unavailable" });
  existing.account_id = "123";
  existing.external_id = "db/other";
  existing.resource_locator = "role:db/other";
  await assert.rejects(store.source(appId), { code: "app_environment_unavailable" });
  source.environmentId = "";
  await assert.rejects(store.source(appId), { code: "app_environment_unavailable" });
});

test("a1_resources data deployment carries the same target through migration and credential rotation", async () => {
  const resources = await resourceTarget(target, deploymentId, db(snapshot), env);
  resources.databasePin = databaseReservation(resources, null, env);
  const calls: string[] = [];
  await finalizeDeploy({
    env,
    appsAdminUrl: "postgres://host/postgres",
    readOriginAuth: () => ORIGIN_CONFIG,
    async runMigrations(_url, params) {
      assert.equal(params.resources, resources);
      calls.push("migration");
      return { applied: [] };
    },
    async provisionDb(_url, params) {
      assert.equal(params.resources, resources);
      calls.push("provision");
      return { ...resources, connectionString: "postgres://" + resources.role + "@host/" + resources.database };
    },
    fcOps: {
      async ensureFunction(_name, args) {
        assert.equal(new URL(args.env.DATABASE_URL).username, resources.role);
        calls.push("function");
      },
      ensureHttpTrigger: async () => ({ internetUrlDisabled: true as const }),
      ensureCustomDomain: async (_fn, domain) => "http://" + domain,
    },
  }, {
    appId, orgId, slug: row.slug, resources, appType: "data_app", functionNamingMode: "environment_code",
    environmentCode: code, fcFunctionName: code, ossObjectName: resources.artifactKey!,
    migrations: [{ name: "0001_init.sql", sql: "select 1" }],
    declaration: { build: { kind: "python", output: "." },
      start: { fcRuntime: "custom.debian12", command: ["python3"], args: ["app.py"], port: 8088 } },
  });
  assert.deepEqual(calls, ["migration", "provision", "function"]);
});

test("a1_resources fails closed before deployment on same-profile instance or host drift", async () => {
  const database = "tc_org_" + orgId.replaceAll("-", "");
  const bound = { ...snapshot, bindings: [{ ...binding, purpose: "database", is_exclusive: true,
    external_id: "db/" + database, resource_locator: "database:db/" + database,
    subpath: "env_" + environmentId.replaceAll("-", ""), evidence: { version: "admin-a:5432/runtime-a:5432" } }] };
  const config = { ...env, APPS_DB_ADMIN_URL: "postgres://admin-a/postgres", APPS_DB_APP_URL: "postgres://runtime-a" };
  await resourceTarget(target, null, db(bound), config);
  for (const drift of [{ APPS_RDS_INSTANCE_ID: "db-b" }, { APPS_DB_ADMIN_URL: "postgres://admin-b" },
    { APPS_DB_APP_URL: "postgres://runtime-b" }, { APPS_DB_ADMIN_URL: "postgres://admin-a/postgres?host=admin-b" }]) {
    await assert.rejects(resourceTarget(target, null, db(bound), { ...config, ...drift }), { code: "app_environment_unavailable" });
  }
});

test("a1_resources final adapter does not connect through a stale cached profile", async () => {
  const resources = await resourceTarget(target, deploymentId, db(snapshot), env);
  resources.databasePin = databaseReservation(resources, null, env);
  let writes = 0;
  for (const drift of [{ APPS_RDS_INSTANCE_ID: "db-b" }, { APPS_DB_ADMIN_URL: "postgres://admin-b/postgres" }]) {
    await assert.rejects(finalizeDeploy({
      env: { ...env, ...drift },
      readOriginAuth: () => ORIGIN_CONFIG,
      async provisionDb() { writes++; throw Error(); },
      async runMigrations() { writes++; throw Error(); },
      fcOps: {
        async ensureFunction() { writes++; },
        ensureHttpTrigger: async () => ({ internetUrlDisabled: true as const }),
        ensureCustomDomain: async (_fn, domain) => "http://" + domain,
      },
    }, {
      appId, orgId, slug: row.slug, resources, appType: "data_app", functionNamingMode: "environment_code",
      environmentCode: code, fcFunctionName: code, ossObjectName: resources.artifactKey!,
      migrations: [{ name: "0001_init.sql", sql: "select 1" }],
      declaration: { build: { kind: "python", output: "." },
        start: { fcRuntime: "custom.debian12", command: ["python3"], args: ["app.py"], port: 8088 } },
    }));
  }
  assert.equal(writes, 0);
});
