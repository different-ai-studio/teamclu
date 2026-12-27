import { test } from "node:test";
import assert from "node:assert/strict";
import { assertFence, operationFence, environmentCommit } from "../../src/lib/app-environments/fence.js";
import { reclaimStaleDeploy } from "../../src/lib/provisioning/app-deploy-reclaim.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";
import { preflightAppDeploy } from "../../src/lib/provisioning/app-deploy-preflight.js";

const stale = { appId: "a", environmentId: "e", operationId: "o", generation: 1 };

test("a1_fence stale owner stops before external work", async () => {
  let effects = 0;
  const db = { async rpc(name: string, args: unknown) {
    assert.equal(name, "assert_environment_fence");
    assert.deepEqual(args, { p_app: "a", p_environment: "e", p_op: "o", p_generation: 1 });
    return { error: { code: "55000", message: "stale_environment_operation" }, data: null };
  }};
  await assert.rejects(assertFence(stale, db).then(() => ++effects), { code: "stale_environment_operation" });
  assert.equal(effects, 0);
  assert.throws(() => operationFence({ id: "o", app_id: "a", generation: 1 }, "e"), { code: "stale_environment_operation" });
});

test("a1_fence in-flight active deploy cannot be reclaimed by TTL", async () => {
  const result = await reclaimStaleDeploy({
    async pendingOperation() { return { id: "o", kind: "deploy", inFlight: true, updatedAt: new Date(1).toISOString(), environmentId: "e" }; },
    async releaseOperation() { assert.fail(); },
    async abandonApp() { assert.fail(); },
  }, "a", { fcStatus: "deploying", deployStartedAt: new Date(1), deployToken: "token" });
  assert.equal(result, "blocked");
});

function fixture(failure?: string) {
  const appId = "00000000-0000-4000-8000-000000000001";
  const environmentId = "00000000-0000-4000-8000-000000000002";
  const attempt = "00000000-0000-4000-8000-000000000003";
  const id = "00000000-0000-4000-8000-000000000004";
  const declaration = {
    build: { kind: "node", output: ".output" },
    start: { fcRuntime: "custom.debian10", command: ["/var/fc/lang/nodejs20/bin/node"], args: ["server.js"], port: 9000, layers: [] },
  };
  const revision = "sha256:" + "a".repeat(64);
  const token = preflightAppDeploy(appId, revision, declaration, null,
    { region: "cn-hangzhou", capabilities: [], catalogComplete: true }).token;
  const state: any = {
    apps: [{ id: appId, app_code: "a-k7m2q9vx4n8p", name: "Managed", slug: "managed",
      team_id: "team-1", created_by_actor_id: "actor-app-1", type: "static_web", runtime: "node",
      fc_function_name: "managed", provision_status: "ready", fc_status: "awaiting_build",
      deploy_token: token, deploy_attempt_id: attempt, auth_mode: "none", start_spec: null,
      default_environment_id: environmentId, default_work_environment_id: environmentId, multi_environment_enabled_at: null }],
    app_environments: [{ id: environmentId, app_id: appId }],
    app_environment_migrations: [{ app_id: appId, initial_environment_id: environmentId, phase: "active" }],
    app_lifecycle_operations: [{ id, app_id: appId, environment_id: environmentId, generation: 3, token, kind: "deploy", status: "pending" }],
  };
  const calls: any[] = [];
  const db = appsSupabase({ sharedState: state, calls });
  const rpc = db.rpc.bind(db);
  let hash: string;
  const results: string[] = [];
  db.rpc = async (name, args) => {
    if (name === "assert_environment_fence") {
      assert.equal(args.p_generation, 3);
      return { data: null, error: failure === "stale" ? { code: "55000", message: "stale_environment_operation" } : null };
    }
    if (name === "finalize_environment_deploy") {
      assert.equal(args.p_op, id);
      assert.equal(args.p_generation, 3);
      assert.equal(args.p_result.attempt, attempt);
      results.push(args.p_result.status);
      hash = args.p_result.requestHash;
      Object.assign(state.apps[0], args.p_result.deployment);
      return { data: state.apps[0], error: null };
    }
    if (name === "replay_environment_deploy") return { data: hash === args.p_request_hash ? state.apps[0] : null, error: null };
    assert.notEqual(name, "finish_app_lifecycle");
    return rpc(name, args);
  };
  let effects = 0;
  const repo = appsRepo(db, { finalizeDeploy: async () => {
    effects++;
    if (failure) throw Object.assign(new Error("failed"), { providerOutcomeUnknown: failure === "unknown" });
    return { fcEndpoint: "https://fixture.invalid" };
  }});
  return { calls, results, report: (token: string) => repo.updateApp(appId, { fcStatus: "building", deployToken: token }),
    effects: () => effects, finalize: (patch = {}) =>
    repo.finalizeDeploy(appId, { deployToken: token, revision, declaration, ...patch }) };
}

test("a1_fence active finalize and duplicate have only one provider effect", async () => {
  const f = fixture();
  await f.finalize();
  await f.finalize();
  await assert.rejects(f.finalize({ revision: "sha256:" + "b".repeat(64) }), { code: "deploy_token_mismatch" });
  assert.equal(f.effects(), 1);
  assert.deepEqual(f.results, ["succeeded"]);
  assert.ok(!f.calls.some(c => c.table === "apps" && c.op === "update" && c.row.fc_status === "live"));
});

test("a1_fence stale owner, known error and unknown provider outcome", async () => {
  for (const reason of ["stale", "known", "unknown"]) {
    const f = fixture(reason);
    await assert.rejects(f.finalize(), reason === "stale" ? { code: "stale_environment_operation" } : reason === "known" ? { statusCode: 502 } : { providerOutcomeUnknown: true });
    assert.equal(f.effects(), reason === "stale" ? 0 : 1);
    assert.deepEqual(f.results, reason === "known" ? ["failed"] : []);
  }
});

test("a1_fence gateway receipt uses the same commit, with a distinct gateway identity", async () => {
  const c = environmentCommit(stale, "t", "attempt", "revision", "hash");
  const client = c.receiptClient({ async rpc(name, args: any) {
    assert.equal(name, "finalize_environment_deploy");
    assert.equal(args.p_result.gateway.p_environment_id, "gateway");
    assert.equal(args.p_result.deployment.fc_status, "live");
    return { data: {}, error: null };
  }});
  await client.rpc("app_api_stage_one_finalize_deploy", {
    p_operation_id: "o", p_token: "t", p_attempt_id: "attempt", p_environment_id: "gateway", p_deployment: { fc_status: "live" },
  });
});

test("a1_fence late build progress cannot change a different attempt", async () => {
  const f = fixture();
  await assert.rejects(f.report("other-attempt"), { code: "deploy_token_mismatch" });
  assert.equal(f.effects(), 0);
  assert.ok(!f.calls.some(c => c.table === "apps" && c.op === "update"));
});

test("a1_fence stale active build finishes atomically without a separate lock release", async () => {
  const result = await reclaimStaleDeploy({
    async pendingOperation() { return { id: "o", kind: "deploy", inFlight: false, updatedAt: new Date(1).toISOString(), environmentId: "e" }; },
    async releaseOperation() { assert.fail(); },
    async abandonApp(appId, expected) {
      assert.equal(appId, "a");
      assert.deepEqual(expected, { fcStatus: "building", deployToken: "token" });
      return true;
    },
  }, "a", { fcStatus: "building", deployStartedAt: new Date(1), deployToken: "token" });
  assert.equal(result, "reclaimed");
});
