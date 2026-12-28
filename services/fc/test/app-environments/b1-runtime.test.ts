import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { appsSupabase } from "../fixtures/apps-repository.js";
import { resolveRuntimeSecrets } from "../../src/lib/provisioning/app-runtime-secrets.js";
import { authenticateRuntimeToken, seal } from "../../src/lib/provisioning/app-secrets.js";
import { readBoundRuntime, resolveDatabasePassword } from "../../src/lib/provisioning/app-database-secret.js";
import { pgNames } from "../../src/lib/provisioning/pg-name.js";
import { runAppMigrations } from "../../src/lib/provisioning/app-migrations.js";
import { provisionAppPostgres } from "../../src/lib/provisioning/app-postgres.js";

const appId = randomUUID(), initial = randomUUID(), environmentId = randomUUID(), orgId = randomUUID();
const fence = { appId, environmentId, attemptId: randomUUID(), operationId: randomUUID(), generation: "1", token: "token" };
const target = { appId, environmentId, mode: "active" } as const;
const env = { ALIYUN_ACCOUNT_ID: "123", APPS_REGION: "cn-hangzhou", APPS_OSS_BUCKET: "archive" };
process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

function fixture() {
  const state = {
    app_secret_mode: [{ singleton: true, enabled: true }],
    app_environment_migrations: [{ app_id: appId, phase: "active", initial_environment_id: initial }],
    app_environments: [initial, environmentId].map(id => ({ id, app_id: appId, lifecycle: "active" })),
    app_secrets: [] as any[],
  };
  const admin = appsSupabase({ sharedState: state });
  const rows = state.app_secrets;
  admin.rpc = async (name: string, args: any) => {
    assert.equal(name, "environment_runtime_secret");
    const { p_fence, p_candidate, p_kind } = args;
    assert.equal(p_fence.appId, appId);
    let row = rows.find(r => r.kind === p_kind && r.app_environment_id === p_fence.environmentId);
    if (!row && p_candidate) {
      row = { ...p_candidate, app_id: appId, app_environment_id: p_fence.environmentId, kind: p_kind,
        credential_revision: 1, encryption_version: 2, revoked_at: null };
      rows.push(row);
    }
    return { data: row ?? null, error: null };
  };
  const ctx = { admin, appId, appEnvironmentId: environmentId, runtime: null, storage: true, action: true,
    checkFence: async () => {}, fence };
  return { admin, ctx, rows };
}

test("explicit authentication never probes a sibling or treats a V1 secret as secondary", async () => {
  const { admin, rows } = fixture();
  const kind = "action_token";
  rows.push({ id: randomUUID(), app_id: appId, app_environment_id: initial, kind, ciphertext: seal(kind, "old"),
    encryption_version: 1, credential_revision: 1, revoked_at: null });
  assert.deepEqual(await authenticateRuntimeToken(admin, appId, kind, "old"), { environmentId: initial });
  assert.equal(await authenticateRuntimeToken(admin, appId, kind, "old", environmentId), null);
  rows.push({ ...rows[0], app_environment_id: environmentId });
  await assert.rejects(authenticateRuntimeToken(admin, appId, kind, "old", environmentId));
});

test("each fence reuses its own sealed IDs, never sibling ciphertext or revoked credentials", async () => {
  const { ctx, rows, admin } = fixture();
  const first = await resolveRuntimeSecrets({ ...ctx, appEnvironmentId: initial, fence: { ...fence, environmentId: initial } });
  const second = await resolveRuntimeSecrets(ctx);
  const retry = await resolveRuntimeSecrets({ ...ctx, runtime: second.values });
  assert.deepEqual(retry.values, second.values);
  assert.equal(new Set(rows.map(r => r.id)).size, 6);
  assert.equal(new Set([...Object.values(first.values), ...Object.values(second.values)]).size, 6);
  assert.deepEqual(await authenticateRuntimeToken(admin, appId, "action_token", second.values.TEAMCLU_ACTION_TOKEN, environmentId), { environmentId });
  await second.verify({ ...second.values, TEAMCLU_APP_ENVIRONMENT_ID: environmentId });
  await assert.rejects(second.verify({ ...second.values, TEAMCLU_APP_ENVIRONMENT_ID: initial }));
  await assert.rejects(resolveRuntimeSecrets({ ...ctx, appEnvironmentId: initial }));
  rows[3].revoked_at = "now";
  await assert.rejects(resolveRuntimeSecrets(ctx));
  rows[3].revoked_at = null;
  rows[3].ciphertext = rows[0].ciphertext;
  await assert.rejects(resolveRuntimeSecrets(ctx));
});

test("verified resource snapshot must agree with the deploy generation, address and attempt", async () => {
  const { resolveRuntimeTarget } = await import("../../src/lib/app-environments/runtime.js");
  const code = "e-k7m2q9vx4n8p";
  const app = { id: appId, org_id: orgId, slug: "demo", app_code: "a-k7m2q9vx4n8p",
    infra_profile: null, function_naming_mode: "environment_code", fc_function_name: code, fc_region: env.APPS_REGION };
  const data = { app, environmentId, code, initial: false, generation: 1, bindings: [], currentDeploymentId: null };
  const db = { async rpc(name: string, args: any) {
    assert.equal(name, "read_environment_deploy_target");
    assert.deepEqual(args.p_fence, fence);
    return { data, error: null };
  }};
  const get = () => resolveRuntimeTarget(target, fence, fence.attemptId, db, env);
  const resources = await get();
  assert.equal(resources.functionName, code);
  assert.equal(resources.schema, "env_" + environmentId.replaceAll("-", ""));
  const { admin } = fixture();
  assert.equal(await readBoundRuntime(admin, resources, async () => assert.fail(), { fence, exists: async () => false }), null);
  await assert.rejects(resolveRuntimeTarget(target, fence, randomUUID(), db, env));
  data.generation++;
  await assert.rejects(get());
  data.generation--;
  app.fc_function_name = app.app_code;
  await assert.rejects(get());
});

const adminUrl = process.env.TEST_APP_ROLE_RETIREMENT_PG_URL;
test("same app migrations, grants and ledger stay local even after a failed migration", { skip: !adminUrl }, async () => {
  const target = { orgId, appId, slug: "sample" };
  const resources = { ...target, ...pgNames(target, environmentId), environmentId, functionNamingMode: "environment_code" as const };
  const { databaseReservation } = await import("../../src/lib/app-environments/resources.js");
  const { admin, rows } = fixture();
  const profile = { ...env, APPS_DB_ADMIN_URL: adminUrl, APPS_DB_APP_URL: adminUrl, APPS_RDS_INSTANCE_ID: "db" };
  const ctx = { ...target, admin, env: profile, checkFence: async () => {}, fence, runtime: null, deployedType: null,
    resources: { ...resources, databasePin: databaseReservation(resources, null, profile), generation: 1,
      initial: false, environmentCode: "e-k7m2q9vx4n8p", currentDeploymentId: null, functionId: null, functionName: "e-k7m2q9vx4n8p",
      account: "123", region: env.APPS_REGION, infraProfile: null, filePrefix: "", fileBucket: "", artifactBucket: "",
      artifactPrefix: "", artifactKey: null, bindings: [] } };
  const password = await resolveDatabasePassword(ctx), databasePassword = "fixture-main";
  assert.equal(rows[0].kind, "database_password");
  const main = await provisionAppPostgres(adminUrl!, { ...target, password: databasePassword });
  const other = await provisionAppPostgres(adminUrl!, { ...target, resources, password });
  const a = postgres(main.connectionString), b = postgres(other.connectionString);
  try {
    const migrations = [{ name: "0001.sql", sql: "create table items(id int); insert into items values(1)" }];
    await runAppMigrations(adminUrl!, { ...target, migrations, databasePassword });
    await runAppMigrations(adminUrl!, { ...target, resources, migrations, databasePassword: password });
    assert.equal(await resolveDatabasePassword(ctx), password);
    await b`delete from items`;
    await assert.rejects(runAppMigrations(adminUrl!, { ...target, resources, databasePassword: password,
      migrations: [...migrations, { name: "0002.sql", sql: "delete from " + main.schema + ".items" }] }));
    await a`create table future(id int)`;
    await assert.rejects(b.unsafe("select * from " + main.schema + ".future"), { code: "42501" });
    await assert.rejects(a.unsafe("select * from " + other.schema + ".items"), { code: "42501" });
    assert.equal((await a`select * from items`).length, 1);
    assert.equal((await a`select * from _teamclu_migrations`).length, 1);
    assert.equal((await b`select * from _teamclu_migrations`).length, 1);
    // Secondary deployments never predate A2. A missing row cannot be recovered from FC.
    rows.splice(0);
    await assert.rejects(resolveDatabasePassword({ ...ctx, deployedType: "data_app", runtime: { DATABASE_URL: other.connectionString },
      resources: { ...ctx.resources, currentDeploymentId: randomUUID() } }));
    assert.equal(rows.length, 0);
  } finally { await Promise.all([a.end(), b.end()]); }
});

test("secondary SQL readers never inherit the initial password or manual override", async () => {
  const { workbenchPassword } = await import("../../src/lib/provisioning/app-sql-reader-config.js");
  const config = { controlUrl: "", coordinationKey: "", passwords: {}, readerKey: Buffer.alloc(32, 7) };
  const secondary = { orgId, appId, resources: { initial: false, environmentId } };
  const original = workbenchPassword(config, { orgId, appId });
  const reader = workbenchPassword(config, secondary);
  assert.ok(reader && original && reader !== original);
  assert.equal(workbenchPassword({ ...config, passwords: { [appId]: "legacy" } }, secondary), reader);
  const old = { ...secondary, resources: { initial: true, environmentId: initial } };
  assert.equal(workbenchPassword(config, old), original);
});

test("secondary finalize injects only its identity, rejects reserved overrides before writing", async t => {
  const { installOriginEnv } = await import("../fixtures/apps-origin-auth/config.js");
  const { finalizeDeploy } = await import("../../src/lib/provisioning/app-deploy.js");
  const { resourceTarget } = await import("../../src/lib/app-environments/resources.js");
  t.after(installOriginEnv());
  const code = "e-k7m2q9vx4n8p";
  const app = { id: appId, org_id: orgId, slug: "demo", app_code: "a-k7m2q9vx4n8p",
    infra_profile: null, function_naming_mode: "environment_code", fc_function_name: code, fc_region: env.APPS_REGION };
  const data = { app, environmentId, code, initial: false, generation: 1, bindings: [], currentDeploymentId: null };
  const resources = await resourceTarget(target, null, { rpc: async () => ({ data, error: null }) }, env);
  const writes: any[] = [];
  const release = (userEnv: Record<string, string>) => finalizeDeploy({ fcOps: {
    ensureFunction: async (name, spec) => { writes.push([name, spec.env]); },
    ensureHttpTrigger: async () => ({ internetUrlDisabled: true as const }),
    ensureCustomDomain: async (_, domain) => "http://" + domain,
  } }, { appId, orgId, slug: "demo", appType: "static_web", functionNamingMode: "environment_code", environmentCode: code,
    userEnv, resources, deploymentEnvironmentId: environmentId, verifyRuntimeSecrets: async () => {},
    fcFunctionName: code, ossObjectName: "" });
  await release({ COLOR: "red" });
  assert.equal(writes[0][0], code);
  assert.equal(writes[0][1].TEAMCLU_APP_ENVIRONMENT_ID, environmentId);
  assert.equal(writes[0][1].COLOR, "red");
  await assert.rejects(release({ TEAMCLU_APP_ENVIRONMENT_ID: initial }));
  await assert.rejects(release({ DATABASE_URL: "wrong" }));
  assert.equal(writes.length, 1);
});

test("service finalizes the authorized projection with the claimed variables, credentials and FC receipt", async t => {
  const { appsRepo } = await import("../fixtures/apps-repository.js");
  const { preflightAppDeploy } = await import("../../src/lib/provisioning/app-deploy-preflight.js");
  const config = { ...env, TEAMCLU_APP_ENVIRONMENT_PILOT_IDS: appId, APPS_CLOUD_API_URL: "https://example.invalid" };
  for (const [k,v] of Object.entries(config)) {
    const saved = process.env[k];
    t.after(() => { if (saved === undefined) delete process.env[k]; else process.env[k] = saved; });
    process.env[k] = v;
  }
  const code = "e-k7m2q9vx4n8p", revision = "sha256:" + "c".repeat(64), gitCommitSha = "a".repeat(40);
  const declaration = { build: { kind: "container" }, start: { port: 8080 } };
  const { token } = preflightAppDeploy(appId, revision, declaration, null, { region: env.APPS_REGION, capabilities: [] });
  const operation = { ...fence, token };
  const app = { id: appId, org_id: orgId, slug: "demo", app_code: "a-k7m2q9vx4n8p", team_id: "team-1",
    created_by_actor_id: "actor-app-1", infra_profile: null, type: "static_web", function_naming_mode: "app_code",
    default_environment_id: initial, default_work_environment_id: initial, multi_environment_enabled_at: "2026-01-01",
    fc_function_name: "a-k7m2q9vx4n8p", fc_region: env.APPS_REGION, oss_bucket: null,
    git_remote_url: "https://github.com/example/demo.git" };
  const projection = { environment_code: code, deploy_token: token, deploy_attempt_id: fence.attemptId, fc_status: "building",
    function_naming_mode: "environment_code", fc_function_name: code };
  const { admin, rows } = fixture();
  await admin.from("apps").insert(app);
  const secret = admin.rpc.bind(admin);
  let claimed: any, sent: any, receipt: any;
  admin.rpc = async (name: string, args: any) => {
    if (name === "environment_operation") {
      assert.equal(args.p_environment, environmentId);
      switch (args.p_action) {
        case "put": claimed = args.p_input; return { data: claimed };
        case "read": return { data: { operation, revision: "v", branch: "test", projection, snapshot: {} } };
        case "claim": return { data: { variables: [claimed], envDeployedAt: new Date().toISOString() } };
        case "finish": receipt = args.p_input; return { data: { ...app, ...projection, fc_status: "live" } };
      }
    }
    if (name === "read_environment_deploy_target") {
      assert.deepEqual(args.p_fence, operation);
      return { data: { app: { ...app, ...projection }, initial: false, code, environmentId, generation: 1,
        currentDeploymentId: null, bindings: [] } };
    }
    if (name === "environment_runtime_secret") return secret(name, args);
    if (name === "assert_environment_fence" || name === "reserve_environment_function") {
      assert.equal(args.p_op, operation.operationId);
      return { data: null };
    }
    assert.fail(name);
  };
  t.mock.method(globalThis, "fetch", async () => Response.json({ name: "test", commit: { sha: gitCommitSha } }));
  const repo = appsRepo(admin, {
    appFunctionExists: async () => false,
    readAppFunction: async () => ({ functionName: code, functionId: "test-id", functionArn: "acs:fc:cn-hangzhou:123:functions/" + code }),
    finalizeDeploy: async (input: any) => {
      sent = input;
      await input.verifyRuntimeSecrets({ ...input.storageEnv, ...input.cronSigningEnv, TEAMCLU_APP_ENVIRONMENT_ID: environmentId });
      return { providerOutcome: "confirmed", fcEndpoint: "https://example.invalid" };
    },
  }).withAppEnvironment(environmentId);
  const service = { ...repo, isAppCreator: async () => true, resolveAppCallerPermissionForApp: async () => ({ level: "admin", callerUserId: "user" }), getAppRuntimeInfo: async () => ({ originSecurity: { driftFields: [] }, currentDeployment: null }),
    presentApp: async (row: any) => row };
  await service.putAppEnv(appId, "KEY", { value: "private", isSecret: true });
  assert.equal(claimed.value, null);
  const input = { declaration, deployToken: token, revision, gitCommitSha, image: "registry.invalid/project/demo:tag" };
  await service.finalizeDeploy(appId, input);
  assert.equal(sent.deploymentEnvironmentId, environmentId);
  assert.equal(sent.fcFunctionName, code);
  assert.equal(sent.userEnv.KEY, "private");
  assert.ok(rows.length && rows.every(r => r.app_environment_id === environmentId));
  assert.equal(receipt.functionBinding.id, "test-id");
  assert.equal(receipt.status, "succeeded");
  assert.ok(!JSON.stringify(receipt).includes("private"));
});
