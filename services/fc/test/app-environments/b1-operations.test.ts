import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";
import { environmentCommit } from "../../src/lib/app-environments/fence.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { environmentOperations } from "../../src/lib/app-environments/operations.js";
import { lifecycleRpc } from "../../src/lib/app-lifecycle.js";

test("preserves environment access errors at the operation boundary", async () => {
  for (const [code, statusCode] of [["PT403", 403], ["PT404", 404], ["PT409", 409]]) {
    await assert.rejects(lifecycleRpc({ rpc: async () => ({ error: { code } }) }, "environment_operation", {}), { statusCode });
  }
});

test("rejects foreign fences and forwards exact bigint generation, attempt and request hash", async () => {
  const calls: any[] = [];
  const fence = { appId: "a", environmentId: "e", operationId: "o", attemptId: "t", generation: "9007199254740993", token: "token" };
  const ops = environmentOperations({ rpc: async (_name: string, args: any) => {
    calls.push(args);
    return { data: args.p_action === "begin" ? fence : {}, error: null };
  } }, "user", { appId: "a", environmentId: "e", mode: "active" });
  const result = await ops.beginEnvironmentOperation("deploy", "revision", "key", { token: "token", attemptId: "t", revision: "sha" });
  await ops.transition("claim", result, { requestHash: "a".repeat(64) });
  assert.deepEqual(calls[1], { p_user: "user", p_app: "a", p_environment: "e", p_action: "claim",
    p_input: { ...fence, requestHash: "a".repeat(64) } });
  await assert.rejects(ops.transition("claim", { ...result, environmentId: "other" }), { code: "stale_environment_operation" });
  assert.equal(calls.length, 2);
});


test("secondary cancellation, build callbacks and variables use scoped credentials only", async t => {
  const appId = "00000000-0000-4000-8000-000000000001";
  const initial = "00000000-0000-4000-8000-000000000002";
  const second = "00000000-0000-4000-8000-000000000003";
  const saved = process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  t.after(() => {
    if (saved === undefined) delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    else process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = saved;
  });
  const state = {
    apps: [{ id: appId, team_id: "team-1", created_by_actor_id: "actor-app-1", name: "test", slug: "test",
      default_environment_id: initial, default_work_environment_id: initial, multi_environment_enabled_at: "2026-01-01",
      deploy_token: "initial" }],
    app_environments: [initial, second].map(id => ({ id, app_id: appId })),
    app_environment_migrations: [{ app_id: appId, initial_environment_id: initial, phase: "active" }],
    app_env_vars: [{ app_id: appId, key: "COLOR", value: "blue", is_secret: false }],
  };
  const db = appsSupabase({ sharedState: state });
  const rpc = db.rpc.bind(db);
  const calls: string[] = [];
  const fence = { appId, environmentId: second, operationId: "owner", generation: "5", token: "second", attemptId: "attempt" };
  db.rpc = async (name: string, args: any) => {
    if (name !== "environment_operation") return rpc(name, args);
    assert.equal(args.p_environment, second);
    assert.ok(args.p_user);
    calls.push(args.p_action);
    if (args.p_action === "read") return { data: { revision: "v", operation: fence,
      projection: { environment_code: "e-123456789abc", deploy_token: "second" } } };
    if (args.p_action === "put") return { data: args.p_input };
    if (args.p_action === "list") return { data: { items: [], canWrite: true } };
    if (args.p_action === "cancel") {
      assert.deepEqual(args.p_input, fence);
      return { data: true };
    }
    assert.equal(args.p_action, "delete");
    return { data: true };
  };
  const repo = appsRepo(db).withAppEnvironment(second);
  process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = "";
  await assert.rejects(repo.listAppEnv(appId), { statusCode: 503 });
  process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = appId;
  assert.deepEqual((await repo.listAppEnv(appId)).items, []);
  assert.equal((await repo.putAppEnv(appId, "COLOR", { value: "red" })).value, "red");
  assert.equal(await repo.deleteAppEnv(appId, "COLOR"), true);
  assert.deepEqual(await repo.cancelAppDeployPreflight(appId, { deployToken: "initial" }), { cancelled: false });
  assert.deepEqual(await repo.cancelAppDeployPreflight(appId, { deployToken: "second" }), { cancelled: true });
  await assert.rejects(repo.updateApp(appId, { fcStatus: "building", deployToken: "initial" }), { code: "deploy_token_mismatch" });
  assert.deepEqual(calls, ["list", "put", "delete", "read", "read", "cancel", "read"]);
  assert.equal(state.apps[0].deploy_token, "initial");
  assert.equal(state.app_env_vars[0].value, "blue");
  // Visibility alone admits an explicit pilot request to the environment
  // gate. It cannot grant an app-wide write on either side of activation.
  const elevated = { ...repo, resolveAppCallerPermissionForApp: async () => ({
    level: "read", inherited: false, callerUserId: "user-app-1",
  }) };
  assert.equal(await elevated.deleteAppEnv(appId, "COLOR"), true);
  assert.deepEqual(await elevated.cancelAppDeployPreflight(appId, { deployToken: "second" }), { cancelled: true });
  await assert.rejects(elevated.updateApp(appId, { name: "unauthorized" }), { statusCode: 403 });
});

test("environment commit rejects mixed attempts and sends scoped receipt only", async () => {
  const f = { appId: "a", environmentId: "e", operationId: "o", attemptId: "t", generation: "1", token: "s" };
  const db = { rpc: async (name: string, args: any) => {
    assert.equal(name, "environment_operation");
    assert.equal(args.p_action, "finish");
    assert.equal(args.p_input.attemptId, "t");
    assert.equal(args.p_input.status, "failed");
    return { data: true, error: null };
  } };
  const ops = environmentOperations(db, "user", { appId: "a", environmentId: "e", mode: "active" });
  assert.throws(() => environmentCommit(f, "s", "x", "rev", "hash", ops), { code: "stale_environment_operation" });
  await environmentCommit(f, "s", "t", "rev", "hash", ops).finish(db);
});

test("preflight rejects mixing a gateway identifier and an explicit application environment", async () => {
  const api = new Hono();
  let called = false;
  const repo = { withAppEnvironment() { called = true; return this; }, async preflightAppDeploy() { return {}; } };
  registerApps(createHonoRouterAdapter(api, { createRepository: () => repo, createAuthRepository: () => ({}) }));
  const path = "/v1/apps/00000000-0000-4000-8000-000000000001/deploy/preflight";
  const res = await api.request(path + "?environmentId=other", {
    method: "POST", headers: { authorization: "Bearer fixture", "content-type": "application/json" },
    body: JSON.stringify({ appEnvironmentId: "00000000-0000-4000-8000-000000000002" }),
  });
  assert.equal(res.status, 400);
  assert.equal(called, false);
});

test("upload resolves the branch from the authorized snapshot, ignoring client branch hints", async t => {
  const appId = "00000000-0000-4000-8000-000000000001";
  const environmentId = "00000000-0000-4000-8000-000000000002";
  const saved = process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
  t.after(() => {
    if (saved === undefined) delete process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS;
    else process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = saved;
  });
  process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS = appId;
  const state = {
    apps: [{ id: appId, team_id: "team-1", created_by_actor_id: "actor-app-1", name: "test", slug: "test",
      default_environment_id: environmentId, default_work_environment_id: environmentId,
      multi_environment_enabled_at: "2026-01-01", git_remote_url: "https://github.com/example/demo.git" }],
    app_environments: [{ id: environmentId, app_id: appId }],
    app_environment_migrations: [{ app_id: appId, initial_environment_id: environmentId, phase: "active" }],
  };
  const db = appsSupabase({ sharedState: state });
  const rpc = db.rpc.bind(db);
  const preflightToken = Buffer.from(JSON.stringify({ issuedAt: Date.now() })).toString("base64url");
  db.rpc = async (name: string, args: any) => {
    if (name !== "environment_operation") return rpc(name, args);
    assert.equal(args.p_action, "read");
    return { data: { revision: "v", branch: "team/test",
      projection: { environment_code: "e-123456789abc", deploy_token: preflightToken } } };
  };
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    return Response.json({ name: "team/test", commit: { sha: "b".repeat(40) } });
  });
  const repo = appsRepo(db).withAppEnvironment(environmentId);
  const input = { branch: "main", preflightToken, gitCommitSha: "a".repeat(40), revision: "sha256:" + "c".repeat(64),
    declaration: { build: { kind: "container" }, start: { port: 8080 } } };
  await assert.rejects(repo.deployApp(appId, input), { code: "revision_mismatch" });
  assert.deepEqual(urls, ["https://api.github.com/repos/example/demo/branches/team%2Ftest"]);
});
