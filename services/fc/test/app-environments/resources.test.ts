import test from "node:test";
import assert from "node:assert/strict";
import { resourceTarget } from "../../src/lib/app-environments/resources.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";

const appId = "badcafe0-1111-2222-3333-444444444444";
const environmentId = "badcafe0-2222-3333-4444-555555555555";
const deploymentId = "badcafe0-3333-4444-5555-666666666666";
const orgId = "badcafe0-4444-5555-6666-777777777777";
const target = { appId, environmentId, mode: "active" } as const;
const env = { ALIYUN_ACCOUNT_ID: "123", APPS_REGION: "cn-hangzhou", APPS_OSS_BUCKET: "archive", APPS_RDS_INSTANCE_ID: "db" };
const code = "e-k7m2q9vx4n8p";
const originalName = "original_fn";
const row = { id: appId, slug: "managed", app_code: "a-k7m2q9vx4n8p", org_id: orgId, function_naming_mode: "environment_code",
  infra_profile: null, fc_function_name: null, fc_region: null, oss_bucket: null };
const snapshot = { app: row, environmentId, code, generation: 1, currentDeploymentId: null, bindings: [] };
const binding = { purpose: "function", external_id: "fn1", resource_locator: "function:fn1", subpath: "", account_id: "123",
  region: env.APPS_REGION, infra_profile: null, generation: 0, evidence: { functionName: originalName } };
const old = { ...snapshot, app: { ...row, function_naming_mode: "legacy", fc_function_name: originalName },
  currentDeploymentId: deploymentId, bindings: [binding] };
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
      bindings: [{ ...binding, evidence: { functionName: name } }] };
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
  for (const data of [null, { ...old, environmentId: appId }, { ...old, bindings: [] },
    { ...old, bindings: [binding, binding] }, ...[{ generation: 2 }, { account_id: "456" }, { region: "elsewhere" },
      { infra_profile: "other" }, { evidence: { functionName: "other" } }, { resource_locator: "function:other" }]
      .map(change => ({ ...old, bindings: [{ ...binding, ...change }] }))]) {
    await assert.rejects(resourceTarget(target, null, db(data), env), { code: "app_environment_unavailable" });
  }
});

test("a1_resources runtime and logs use the same fixed environment despite changed defaults", async () => {
  process.env.ALIYUN_ACCOUNT_ID = env.ALIYUN_ACCOUNT_ID;
  process.env.APPS_REGION = env.APPS_REGION;
  delete process.env.APPS_FC_ENDPOINT;
  for (const [mode, name] of [["legacy", originalName], ["app_code", row.app_code], ["environment_code", code]]) {
    const app = { ...row, function_naming_mode: mode, fc_function_name: name, team_id: "team-1", created_by_actor_id: "actor-app-1",
      fc_status: "live", default_environment_id: deploymentId, default_work_environment_id: deploymentId,
      multi_environment_enabled_at: null };
    const state = { apps: [app], app_environments: [{ id: environmentId, app_id: appId }, { id: deploymentId, app_id: appId }],
      app_environment_migrations: [{ app_id: appId, phase: "active", initial_environment_id: environmentId }] };
    const client = appsSupabase({ sharedState: state });
    const rpc = client.rpc.bind(client);
    const data = { ...old, app: { ...row, function_naming_mode: mode, fc_function_name: name },
      bindings: [{ ...binding, evidence: { functionName: name } },
        { ...binding, purpose: "log", external_id: "project/store", resource_locator: "log:project/store", subpath: name }] };
    client.rpc = (key, args) => key === "read_app_environment_resources" ? db(data).rpc(key, args) : rpc(key, args);
    let id = "fn1";
    const seen: string[] = [];
    const repo = appsRepo(client, {
      readRuntimeCatalog: async () => ({ sourceStatus: {}, candidates: [] }),
      readAppOriginSecurity: async (a: any) => { assert.equal(a.environment_code, code); },
      readAppFunction: async (fn: string) => {
        assert.equal(fn, name);
        return { functionId: id, functionName: name, functionArn: "acs:fc:cn-hangzhou:123:functions/" + name };
      },
      appLogDestination: { project: "project", logstore: "store" },
      appLogs: async ({ functionName }: any) => { seen.push(functionName); return { items: [] }; },
    });
    assert.equal((await repo.getAppRuntimeInfo(appId)).currentDeployment.functionName, name);
    await repo.getAppLogs(appId);
    id = "replaced";
    await assert.rejects(repo.getAppRuntimeInfo(appId), { code: "app_environment_unavailable" });
    await assert.rejects(repo.getAppLogs(appId), { code: "app_environment_unavailable" });
    assert.deepEqual(seen, [name]);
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
