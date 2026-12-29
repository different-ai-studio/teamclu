import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { appsSupabase } from "../fixtures/apps-repository.js";
import { readBoundRuntime, resolveDatabasePassword, verifyServingDatabase } from "../../src/lib/provisioning/app-database-secret.js";
import { pgNames, pgEndpoints } from "../../src/lib/provisioning/pg-name.js";
import { connectForProvisioning, ensureAppSchema, provisionAppPostgres, withDatabaseName } from "../../src/lib/provisioning/app-postgres.js";
import { runAppMigrations } from "../../src/lib/provisioning/app-migrations.js";
import { restoreSchemaSnapshot } from "../../src/lib/app-copy/postgres-snapshot.js";
import type { ResourceTarget } from "../../src/lib/app-environments/resources.js";

process.env.APP_SECRETS_ENCRYPTION_KEY = randomBytes(32).toString("base64");
const url = process.env.APP_MIGRATIONS_PG_URL;

function fixture(adminUrl = "postgres://admin.internal/postgres", appUrl = "postgres://db.internal:5444", appId: string = randomUUID()) {
  const orgId = randomUUID(), environmentId = randomUUID(), slug = "sample";
  const names = pgNames({ appId, orgId, slug }, environmentId);
  const resources: ResourceTarget = {
    ...names, appId, orgId, environmentId, environmentCode: "env", generation: 3,
    functionNamingMode: "environment_code", functionName: "fn", functionId: null, currentDeploymentId: null,
    account: "101", region: "cn-hangzhou", infraProfile: null, filePrefix: "", fileBucket: "",
    artifactBucket: "", artifactPrefix: "", artifactKey: null, bindings: [],
    databasePin: { ...names, region: "cn-hangzhou", account: "101", profile: null,
      endpoints: pgEndpoints(adminUrl, appUrl), instance: "instance" },
  };
  const state = {
    app_secret_mode: [{ singleton: true, enabled: true }],
    app_environment_migrations: [{ app_id: appId, initial_environment_id: environmentId }],
    app_environments: [{ id: environmentId, app_id: appId }],
    app_environment_deployments: [] as any[], app_api_stage_one_deploy_receipts: [] as any[],
    app_copy_jobs: [] as any[], app_secrets: [] as any[],
  };
  const admin = appsSupabase({ sharedState: state, projectSelects: true });
  const context = { appId, orgId, slug, resources, admin, runtime: null, deployedType: null,
    env: { APPS_DB_ADMIN_URL: adminUrl, APPS_DB_APP_URL: appUrl, APPS_RDS_INSTANCE_ID: "instance" },
    checkFence: async () => {} };
  function serving() {
    resources.functionId = "bound";
    resources.currentDeploymentId = randomUUID();
    state.app_environment_deployments.push({ verified_id: resources.currentDeploymentId, environment_id: environmentId,
      source_ref: "1".repeat(40), idempotency_key: resources.currentDeploymentId, generation: 1 });
    return { functionId: "bound", functionName: "fn", functionArn: "acs:fc:cn-hangzhou:101:functions/fn",
      environmentVariables: { TEAMCLU_APP_ID: appId, TEAMCLU_STORAGE_TOKEN: "synthetic", OTHER: "unrelated" } };
  }
  return { state, context, serving };
}

test("runtime is limited to the current verified environment, function ID, account and App", async () => {
  const { state, context: { resources, admin }, serving } = fixture();
  const missing = async () => { throw { code: "FunctionNotFound" }; };
  const denied = async () => { throw { code: "AccessDenied", statusCode: 403 }; };
  assert.equal(await readBoundRuntime(admin, resources, denied, { exists: async (name, region, profile) => {
    assert.deepEqual([name, region, profile], ["fn", "cn-hangzhou", null]);
    return false;
  } }), null);
  for (const exists of [async () => true, denied, async () => undefined as any]) {
    await assert.rejects(readBoundRuntime(admin, resources, missing, { exists }));
  }
  const raw = serving();
  const read = (patch: object) => readBoundRuntime(admin, resources, async () => ({ body: { ...raw, ...patch } }));
  assert.deepEqual(await read({}), { TEAMCLU_STORAGE_TOKEN: "synthetic" });
  await assert.rejects(readBoundRuntime(admin, resources, missing));
  for (const patch of [{ functionId: "different" }, { functionName: "other" },
    { functionArn: raw.functionArn.replace(":101:", ":102:") }, { lastUpdateStatus: "Failed" },
    { environmentVariables: { TEAMCLU_APP_ID: randomUUID() } }]) await assert.rejects(read(patch));
  state.app_environment_deployments.length = 0;
  await assert.rejects(read({}));
});

test("reject substituted FC destinations before contacting PostgreSQL and redact provider details", async () => {
  const { context, serving } = fixture();
  serving();
  const { resources, admin } = context;
  await assert.rejects(readBoundRuntime(admin, resources, async () => { throw Error("sensitive"); }),
    (error: Error) => !String(error).includes("sensitive"));
  const c = await ensureAppSchema(async () => {}, { ...context, password: "synthetic",
    baseUrl: withDatabaseName(context.env.APPS_DB_APP_URL, resources.database) });
  for (const value of [c.connectionString.replace("db.internal", "outside.invalid"),
    c.connectionString.replace(":5444", ":5445"), c.connectionString.replace(resources.role, "other"),
    c.connectionString.replace(resources.database, "other"), c.connectionString.replace(/search_path.*/, "other"),
    c.connectionString + "&host=outside.invalid", "https://outside.invalid"]) {
    await assert.rejects(resolveDatabasePassword({ ...context, deployedType: "data_app", runtime: { DATABASE_URL: value } }),
      (error: Error) => !/synthetic|outside|postgres:/.test(String(error)));
  }
});

const pg = { skip: !url && "set APP_MIGRATIONS_PG_URL for isolated Postgres" };
async function reconnect(connection: string, role: string) {
  const db = connectForProvisioning(connection);
  try { assert.equal((await db`select current_user as name`)[0].name, role); }
  finally { await db.end(); }
}

test("a first migration failure and retry reuse the saved password, old instances reconnect", pg, async () => {
  const { context, state } = fixture(url, url);
  const databasePassword = await resolveDatabasePassword(context);
  assert.equal(state.app_secrets.length, 1);
  assert.equal(state.app_secrets[0].kind, "database_password");
  assert.ok(databasePassword === await resolveDatabasePassword(context), "retry before role creation must keep the saved value");
  const migration = { name: "0001_init.sql", sql: "select 1/0" };
  await assert.rejects(runAppMigrations(url!, { ...context, databasePassword, migrations: [migration] }), /migration.*failed/);
  assert.ok(databasePassword === await resolveDatabasePassword(context));
  const result = await runAppMigrations(url!, { ...context, databasePassword, migrations: [{ ...migration, sql: "create table sample(id int)" }] });
  assert.deepEqual(result.applied, [migration.name]);
  const c = await provisionAppPostgres(url!, { ...context, password: databasePassword, preserveExistingPassword: true });
  await reconnect(c.connectionString, c.role);
  assert.equal(state.app_secrets.length, 1);
});

test("adopt only a verified in-service password and never reset a conflicting login", pg, async () => {
  const { context, state, serving } = fixture(url, url);
  const password = randomBytes(18).toString("base64url");
  const c = await provisionAppPostgres(url!, { ...context, password });
  await assert.rejects(resolveDatabasePassword(context));
  serving();
  const live = { ...context, deployedType: "data_app", runtime: { DATABASE_URL: c.connectionString } };
  const wrong = { ...live, runtime: { DATABASE_URL: c.connectionString.replace(password, "different") } };
  await verifyServingDatabase(live);
  await assert.rejects(verifyServingDatabase(wrong));
  assert.equal(state.app_secrets.length, 0, "preflight must not adopt a serving password");
  await assert.rejects(resolveDatabasePassword(wrong));
  assert.equal(state.app_secrets.length, 0);
  assert.ok(password === await resolveDatabasePassword(live));
  await assert.rejects(resolveDatabasePassword(wrong));
  await reconnect(c.connectionString, c.role);
  await provisionAppPostgres(url!, { ...context, password: randomBytes(18).toString("base64url") });
  await assert.rejects(resolveDatabasePassword(live));
});

test("only the exact Copy job may enable a prebuilt NOLOGIN role before its first migration", pg, async () => {
  const { context, state } = fixture(url, url);
  const { resources } = context;
  const job = randomUUID();
  await restoreSchemaSnapshot(url!, context, job, { objects: [], migrations: [] });
  state.app_copy_jobs.push({ id: randomUUID(), target_app_id: context.appId, target_org_id: context.orgId,
    target_environment_id: resources.environmentId, status: "succeeded", resources: { schemaProvisioned: true } });
  await assert.rejects(resolveDatabasePassword(context));
  assert.equal(state.app_secrets.length, 0);
  state.app_copy_jobs[0].id = job;
  const databasePassword = await resolveDatabasePassword(context);
  await runAppMigrations(url!, { ...context, databasePassword, migrations: [{ name: "0001_init.sql", sql: "create table sample(id int)" }] });
  const c = await ensureAppSchema(async () => {}, { ...context, password: databasePassword, baseUrl: withDatabaseName(url!, resources.database) });
  await reconnect(c.connectionString, c.role);
  assert.ok(databasePassword === await resolveDatabasePassword(context));
  const owner = connectForProvisioning(url!);
  try { await owner.unsafe("alter role " + c.role + " nologin"); }
  finally { await owner.end(); }
  await assert.rejects(resolveDatabasePassword(context), "do not re-enable a disabled Copy login");
});

test("a Stage One deployment requires both the marker and the recorded artifact", async () => {
  const { state, context: { resources, admin }, serving } = fixture();
  const raw = serving();
  const marker = "a".repeat(32);
  state.app_api_stage_one_deploy_receipts.push({ attempt_id: resources.currentDeploymentId, app_id: resources.appId,
    provider_function_id: raw.functionId, function_name: raw.functionName, provider_deploy_marker: marker,
    artifact_kind: "fc-zip-checksum", artifact_identity: "100" });
  const read = (codeChecksum: string, value: string) => readBoundRuntime(admin, resources, async () => ({
    ...raw, codeChecksum, environmentVariables: { ...raw.environmentVariables, TEAMCLU_DEPLOY_MARKER: value },
  }));
  assert.ok(await read("100", marker));
  await assert.rejects(read("101", marker));
  await assert.rejects(read("100", "b".repeat(32)));
});

function shadow(source: string, localId: string) {
  const { state, context: { resources, admin }, serving } = fixture(undefined, undefined, "11111111-2222-4333-8444-555555555555");
  const raw = serving();
  resources.currentDeploymentId = localId;
  const row = state.app_environment_deployments[0];
  Object.assign(row, { verified_id: localId, generation: 0, source_ref: source, idempotency_key: "shadow:" + source });
  const read = (codeChecksum: string, marker = "a".repeat(32)) => readBoundRuntime(admin, resources, async () => ({
    ...raw, codeChecksum, environmentVariables: { ...raw.environmentVariables, TEAMCLU_DEPLOY_MARKER: marker },
  }));
  return { state, resources, admin, read, row };
}

test("A1 shadow uses the original Stage One attempt and rejects changed FC credentials before adoption", async () => {
  const attempt = "22222222-2222-4333-8444-555555555555";
  const { state, resources, admin, read, row } = shadow(attempt, "37cc78c6-18d2-891a-9881-17fa55cdf85c");
  assert.ok(await read("100"), "a pinned historical attempt can lack a Stage One receipt");
  state.app_api_stage_one_deploy_receipts.push({ attempt_id: attempt, app_id: resources.appId,
    provider_function_id: "bound", function_name: "fn", provider_deploy_marker: "a".repeat(32),
    artifact_kind: "fc-zip-checksum", artifact_identity: "100" });
  const { ensureSecret } = await import("../../src/lib/provisioning/environment-secrets.js");
  const adopt = async (checksum: string, marker?: string) => {
    const runtime = await read(checksum, marker);
    await ensureSecret(admin, { appId: resources.appId, appEnvironmentId: resources.environmentId, kind: "storage_token" },
      () => runtime!.TEAMCLU_STORAGE_TOKEN!);
  };
  await assert.rejects(adopt("101"));
  await assert.rejects(adopt("100", "b".repeat(32)));
  assert.equal(state.app_secrets.length, 0);
  assert.ok(await read("100"));
  row.source_ref = randomUUID();
  await assert.rejects(read("100"));
  row.idempotency_key = "shadow:" + row.source_ref;
  await assert.rejects(read("100"), "a foreign scoped digest is not a verified attempt");
});

test("A1 legacy adoption remains readable without sending an observation string as a UUID", async () => {
  const source = "legacy-adoption:f4c2d1a1435e6eea5a30cdbb8900c9a5c3dbd626459da9a8797b77071d333a57";
  const { read, admin } = shadow(source, "19f586cf-b385-9d0a-f8bc-c11107beda4a");
  const from = admin.from.bind(admin);
  admin.from = (table: string) => {
    if (table === "app_api_stage_one_deploy_receipts") assert.fail("no attempt for observation");
    return from(table);
  };
  assert.ok(await read("100"));
  await assert.rejects(read("101"));
});
