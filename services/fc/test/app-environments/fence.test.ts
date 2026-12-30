import { makeFcOps } from "../../src/lib/app-platform/aliyun/fc.js";
import { createHash } from "node:crypto";
import { sealV2 } from "../../src/lib/provisioning/environment-secrets.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { assertFence, operationFence, environmentCommit } from "../../src/lib/app-environments/fence.js";
import { reclaimStaleDeploy } from "../../src/lib/provisioning/app-deploy-reclaim.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";
import { preflightAppDeploy } from "../../src/lib/provisioning/app-deploy-preflight.js";
import { appOssObjectName, finalizeDeploy, startDeploy } from "../../src/lib/provisioning/app-deploy.js";
import { DEV_KONG_ADMIN_ORIGIN } from "../../src/lib/app-api/direct-kong-admin.js";
import { ORIGIN_CONFIG } from "../fixtures/apps-origin-auth/config.js";

delete process.env.APPS_CLOUD_API_URL;
process.env.APPS_OSS_BUCKET = "archive";
process.env.ALIYUN_ACCOUNT_ID = "123";
process.env.APPS_REGION = "cn-hangzhou";
delete process.env.APPS_FC_ENDPOINT;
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

function fixture(failure?: string, container = false) {
  const appId = "00000000-0000-4000-8000-000000000001";
  const environmentId = "00000000-0000-4000-8000-000000000002";
  const attempt = "00000000-0000-4000-8000-000000000003";
  const id = "00000000-0000-4000-8000-000000000004";
  const declaration = container ? { build: { kind: "container" }, start: { port: 8080 } } : {
    build: { kind: "node", output: ".output" },
    start: { fcRuntime: "custom.debian10", command: ["/var/fc/lang/nodejs20/bin/node"], args: ["server.js"], port: 9000, layers: [] },
  };
  const revision = "sha256:" + "a".repeat(64);
  let token = preflightAppDeploy(appId, revision, declaration, null,
    { region: "cn-hangzhou", capabilities: [], catalogComplete: true }).token;
  const state: any = {
    app_secret_mode: [{ singleton: true, enabled: false }],
    apps: [{ id: appId, org_id: "00000000-0000-4000-8000-000000000005", function_naming_mode: "legacy", app_code: "a-k7m2q9vx4n8p", name: "Managed", slug: "managed",
      team_id: "team-1", created_by_actor_id: "actor-app-1", type: "static_web", runtime: container ? "container" : "node",
      fc_function_name: "managed", provision_status: "ready", fc_status: "awaiting_build",
      deploy_token: token, deploy_attempt_id: attempt, auth_mode: "none", start_spec: null,
      default_environment_id: environmentId, default_work_environment_id: environmentId, multi_environment_enabled_at: null }],
    app_environments: [{ id: environmentId, app_id: appId }],
    app_environment_migrations: [{ app_id: appId, initial_environment_id: environmentId, phase: "active" }],
    app_lifecycle_operations: [{ id, app_id: appId, environment_id: environmentId, generation: 3, token, in_flight: false, snapshot: container ? {} : { archiveAttemptId: attempt }, kind: "deploy", status: "pending" }],
  };
  const writes: Record<string, string>[] = [];
  const previous = "00000000-0000-4000-8000-000000000006";
  const pin = { account_id: "123", region: "cn-hangzhou", generation: 2, infra_profile: null, is_exclusive: true, subpath: "" };
  const calls: any[] = [];
  const db = appsSupabase({ sharedState: state, calls });
  const rpc = db.rpc.bind(db);
  let hash: string;
  const results: string[] = [];
  const operations: string[] = [];
  db.rpc = async (name, args) => {
    if (name === "app_api_stage_one_deploy_enrollment") {
      const caller = state.enrollment;
      const revoked = state.app_secrets.find(row => row.id === caller?.secretId)?.revoked_at;
      return { data: { caller: revoked ? { ...caller, ciphertext: null } : caller, signingKey: null }, error: null };
    }
    if (name === "read_app_environment_resources") {
      const { id, org_id, slug, app_code, function_naming_mode, fc_function_name } = state.apps[0];
      return { data: { app: { id, org_id, slug, app_code, function_naming_mode, fc_function_name, infra_profile: null },
        code: "e-k7m2q9vx4n8p", environmentId, generation: 3, currentDeploymentId: state.serving ? state.app_environment_deployments[0].verified_id : null,
        bindings: failure === "log-drift" ? [
          { purpose: "log", account_id: "123", region: "cn-hangzhou", generation: 0, infra_profile: null,
            external_id: "project/store", subpath: "managed", resource_locator: "log:project/store" },
          { purpose: "function_address", is_exclusive: true, account_id: "123", region: "cn-hangzhou", generation: 0, infra_profile: null,
            external_id: "managed", subpath: "", resource_locator: "function_address:managed" },
        ] : [...(container ? [] : [{
          purpose: "artifact", is_exclusive: true, account_id: "123", region: "cn-hangzhou", generation: 3, infra_profile: null,
          external_id: "archive", resource_locator: "oss:archive",
          subpath: function_naming_mode === "environment_code" ? "env-deployments/" + environmentId + "/" : "apps/" + id + "/",
        }]), ...(state.serving ? [
          { ...pin, purpose: "function", external_id: "fn1", resource_locator: "function:fn1", evidence: { functionName: fc_function_name } },
          { ...pin, purpose: "function_address", external_id: fc_function_name, resource_locator: "function_address:" + fc_function_name },
        ] : [])] }, error: null };
    }
    if (name === "cancel_app_deploy_preflight") {
      operations.push(name);
      return { data: args.p_token === token, error: null };
    }
    if (name === "confirm_app_copy_deployment") {
      operations.push(name);
      assert.equal(args.p_app, appId);
      assert.equal(args.p_user, "user-app-1");
      return { data: false, error: null };
    }
    if (name === "begin_app_lifecycle") {
      operations.push(args.p_kind);
      if (args.p_kind === "deploy") return { data: state.app_lifecycle_operations[0], error: null };
      return { data: null, error: { code: "55000", message: "lifecycle_conflict" } };
    }
    if (name === "assert_environment_fence") {
      assert.equal(args.p_generation, 3);
      return { data: null, error: failure === "stale" ? { code: "55000", message: "stale_environment_operation" } : null };
    }
    if (name === "reserve_environment_storage") {
      assert.equal(args.p_op, id);
      assert.equal(args.p_pin.bucket, "archive");
      if (args.p_pin.purpose === "storage") {
        assert.equal(args.p_pin.prefix, state.apps[0].function_naming_mode === "environment_code" ? "env-files/" + environmentId + "/" : "app-files/" + appId + "/");
        operations.push("pin-files");
      } else {
        assert.equal(args.p_pin.purpose, "artifact");
      }
      assert.equal(effects, 0);
      return { data: null, error: failure === "archive" ? { code: "55000" } : null };
    }
    if (name === "reserve_environment_function") {
      assert.equal(args.p_name, state.apps[0].fc_function_name);
      assert.equal(args.p_op, id);
      assert.equal(effects, 0);
      return { data: null, error: failure === "reserved" ? { code: "55000", message: "conflicting_function_binding" } : null };
    }
    if (name === "reserve_environment_database") {
      assert.equal(args.p_op, id);
      assert.equal(args.p_generation, 3);
      assert.equal(args.p_pin.endpoints, "admin-a:5432/runtime-a:5432");
      assert.equal(args.p_pin.instance, "db-a");
      assert.equal(effects, 0);
      operations.push(name);
      return { data: null, error: failure === "database" ? { code: "55000", message: "database_binding_conflict" } : null };
    }
    if (name === "finalize_environment_deploy") {
      assert.equal(args.p_op, id);
      assert.equal(args.p_generation, 3);
      assert.equal(args.p_result.attempt, attempt);
      if (args.p_result.status === "succeeded") assert.equal(args.p_result.functionBinding.id, "fn1");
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
  let consumed: string | undefined;
  const repo = appsRepo(db, { appStorage: {
    async verifyBucket() {}, bucketFor: () => "archive", region: "cn-hangzhou", endpoint: "fixture",
  }, appFunctionExists: async () => false, appLogDestination: { project: "other", logstore: "store" }, readAppFunction: async (name: string) => {
    if (state.app_secret_mode[0].enabled && !state.serving && !writes.length) {
      throw Object.assign(new Error("group scoped"), { code: "AccessDenied", statusCode: 403 });
    }
    return {
      codeChecksum: "123",
      ...(container ? { runtime: "custom-container", customContainerConfig: { port: 8080 } }
        : { runtime: "custom.debian10", customRuntimeConfig: declaration.start }),
      environmentVariables: writes.at(-1) ?? state.serving,
      functionId: "fn1", functionName: name, functionArn: "acs:fc:cn-hangzhou:123:functions/" + name,
    };
  }, startDeploy: async (input: any) => startDeploy({ mintUploadUrl: async () => "fixture" }, input), finalizeDeploy: async (input: any) => {
    if (process.env.APPS_CLOUD_API_URL) {
      assert.ok(operations.includes("pin-files"));
      assert.equal(input.storageEnv.TEAMCLU_APP_ID, appId);
      assert.equal(input.storageEnv.TEAMCLU_STORAGE_BUCKET, "archive");
      assert.equal(input.storageEnv.TEAMCLU_STORAGE_PREFIX, input.resources.filePrefix);
    }
    if (input.appType === "data_app") {
      assert.ok(operations.includes("reserve_environment_database"));
      assert.equal(input.resources.databasePin.instance, "db-a");
    }
    if (state.dropEnrollmentBeforeWrite) state.enrollment = null;
    if (state.revokeBeforeWrite) state.app_secrets[0].revoked_at = "now";
    effects++;
    consumed = input.ossObjectName;
    if (["domain", "readiness", "timeout", "verified", "before", "drift", "no-proof"].includes(failure)) {
      return finalizeDeploy({
        readOriginAuth: () => {
          if (failure === "before") throw new Error("invalid configuration");
          return ORIGIN_CONFIG;
        },
        fcOps: {
          async ensureFunction(name, args) {
            assert.equal(name, state.apps[0].fc_function_name);
            writes.push(args.env);
            if (state.fcClient) {
              return makeFcOps(state.fcClient, {
                bucket: "archive", region: "cn-hangzhou", role: undefined, readArchiveChecksum: async () => "123",
              }).ensureFunction(name, args);
            }
            if (state.failWrite) throw new Error("failed");
            assert.deepEqual(args.expectedFunction, { id: state.serving ? "fn1" : null, account: "123", region: "cn-hangzhou" });
            operations.push("write");
            if (!args.verifyDeployment || failure === "no-proof") return;
            return async (wait: boolean) => {
              operations.push(wait ? "ready" : "recheck");
              if (failure === "readiness" || failure === "timeout") throw new Error(failure);
              return { functionId: "fn1", deployMarker: "marker", artifactKind: "fc-zip-checksum" as const,
                artifactIdentity: !wait && failure === "drift" ? "456" : "123" };
            };
          },
          async waitUntilReady(_name, options) {
            assert.equal(options?.requireReportedState, true);
            if (failure === "readiness") throw new Error("unavailable");
            return { status: failure === "timeout" ? "timeout" : "ready" };
          },
          async ensureHttpTrigger() { return { internetUrlDisabled: true }; },
          async ensureCustomDomain(_name, domain) {
            if (state.apps[0].function_naming_mode === "environment_code") {
              assert.equal(domain, "e-k7m2q9vx4n8p." + ORIGIN_CONFIG.routeDomain);
            }
            operations.push("domain");
            if (failure === "domain") throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
            return "http://" + domain;
          },
        },
      }, input);
    }
    if (failure) throw Object.assign(new Error("failed"), { providerOutcomeUnknown: failure === "unknown",
      providerOutcome: failure === "known" ? "not_written" : undefined });
    return { fcEndpoint: "https://fixture.invalid", providerOutcome: "confirmed" };
  }});
  async function serving(env: Record<string, string>, secrets: any[]) {
    state.serving = env;
    state.app_secrets = secrets;
    state.app_environment_deployments = [{ environment_id: environmentId, verified_id: previous,
      generation: 2, idempotency_key: previous, source_ref: revision }];
    state.apps[0].start_spec = declaration.start;
    const info = await repo.getAppRuntimeInfo(appId);
    token = preflightAppDeploy(appId, revision, declaration, info.currentDeployment,
      { region: "cn-hangzhou", capabilities: [], catalogComplete: true }).token;
    state.apps[0].deploy_token = token;
    state.app_lifecycle_operations[0].token = token;
  }
  return { writes, serving, calls, results, operations, state, repo, appId, attempt, token, consumed: () => consumed,
    start: () => repo.deployApp(appId, { preflightToken: token, revision, declaration }),
    report: (token: string) => repo.updateApp(appId, { fcStatus: "building", deployToken: token }),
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

test("FC rejection only releases the fence for a conclusive create or update response", async t => {
  const cases = [
    { status: 400, code: "InvalidArgument", rejected: true },
    { status: 403, code: "AccessDenied", rejected: true, lower: true },
    { status: 409, code: "InvalidArgument" },
    { status: 400, code: "Other" },
    { status: 400, code: "InvalidArgument", missing: true },
    { status: 400, code: "InvalidArgument", conflictingStatus: true },
    { status: 400, code: "InvalidArgument", conflictingCode: true },
    { status: 400, code: "InvalidArgument", nonSdk: true },
    { status: 400, code: "InvalidArgument", wrongCode: true },
    { status: 400, code: "InvalidArgument", readback: true },
    { status: 400, code: "InvalidArgument", create: true, rejected: true },
    { status: 403, code: "AccessDenied", create: true, lower: true, rejected: true },
    { status: 400, code: "InvalidArgument", create: true, container: true, rejected: true },
    { status: 409, code: "FunctionAlreadyExists", create: true },
    { status: 503, code: "ServiceUnavailable", create: true },
    { status: 408, code: "RequestTimeout", create: true },
    { status: 400, code: "InvalidArgument", create: true, conflictingCode: true },
    { status: 400, code: "InvalidArgument", create: true, nonSdk: true },
    { status: 403, code: "AccessDenied", create: true, missing: true },
    { status: 503, code: "ServiceUnavailable" },
    { status: 408, code: "RequestTimeout" },
    { status: 400, code: "InvalidArgument", container: true, rejected: true },
    { status: 503, code: "ServiceUnavailable", container: true },
  ];
  for (const c of cases) await t.test(JSON.stringify(c), async () => {
    const f = fixture("verified", c.container);
    if (!c.create) await f.serving({}, []);
    const activeToken = f.state.apps[0].deploy_token;
    const error = Object.assign(new Error("private-sdk-body"), {
      name: c.nonSdk ? "Error" : "ClientError", statusCode: c.status, code: c.code,
      data: c.missing ? undefined : { ...(c.conflictingStatus ? { statusCode: 500 } : {}),
        ...(c.conflictingCode ? { code: "Other" } : {}),
        ...(c.lower ? { code: c.code } : { Code: c.wrongCode ? "Other" : c.code }), Message: "private-sdk-body" },
    });
    let calls = 0;
    f.state.fcClient = {
      async getFunction(name: string) {
        if (c.create) throw { statusCode: 404, code: "FunctionNotFound" };
        if (calls) throw error;
        return { body: { functionId: "fn1", functionName: name, functionArn: "acs:fc:cn-hangzhou:123:functions/" + name } };
      },
      async updateFunctionWithOptions() {
        calls++;
        if (c.readback) return { body: { functionId: "fn1", codeChecksum: "123" } };
        throw error;
      },
      async createFunctionWithOptions() { calls++; throw error; },
    };
    await assert.rejects(f.finalize(c.container ? { image: "registry.example/apps/a:v1" } : {}), (e: any) => {
      assert.equal(e.code, c.rejected ? (c.create ? "function_create_rejected" : "function_update_rejected") : "provider_outcome_unknown");
      assert.ok(!JSON.stringify(e).includes("private-sdk-body"));
      assert.equal(e.cause, undefined);
      return true;
    });
    assert.equal(calls, 1);
    assert.deepEqual(f.results, c.rejected ? ["failed"] : []);
    if (!c.rejected) {
      assert.equal(f.state.apps[0].fc_status, "deploying");
      assert.equal(f.state.apps[0].deploy_token, activeToken);
    }
  });
});

test("a1_fence origin timeout and unavailable readiness after write freeze until reconciliation", async () => {
  for (const reason of ["domain", "readiness", "timeout", "drift", "no-proof"]) {
    const f = fixture(reason);
    await assert.rejects(f.finalize(), { code: "provider_outcome_unknown", providerOutcomeUnknown: true });
    assert.deepEqual(f.operations, reason === "no-proof" ? ["write"] :
      reason === "domain" ? ["write", "ready", "domain"] :
      reason === "drift" ? ["write", "ready", "domain", "recheck"] : ["write", "ready"]);
    assert.deepEqual(f.results, []);
    assert.equal(f.state.apps[0].fc_status, "deploying");
    assert.equal(f.state.apps[0].deploy_token, f.token);
  }
});

test("a1_fence non-enrolled ZIP upload cannot replace the next attempt's object", async () => {
  const f = fixture();
  f.state.apps[0].fc_status = null;
  f.state.app_lifecycle_operations[0].snapshot = {};
  const started = await f.start();
  const key = appOssObjectName(f.appId, f.attempt);
  assert.equal(started.ossObjectName, key);
  assert.equal(f.state.app_lifecycle_operations[0].snapshot.archiveAttemptId, f.attempt);
  const objects = new Map([[key, "new"]]);
  objects.set(appOssObjectName(f.appId, "00000000-0000-4000-8000-000000000099"), "late");
  objects.set(appOssObjectName(f.appId), "legacy");
  await f.finalize();
  assert.equal(objects.get(f.consumed()), "new");
});

test("a1_fence missing or mismatched ZIP snapshot prevents provider call", async () => {
  for (const snapshot of [{}, { archiveAttemptId: "other" }]) {
    const f = fixture();
    f.state.app_lifecycle_operations[0].snapshot = snapshot;
    await assert.rejects(f.finalize(), { code: "stage_one_deploy_archive_conflict" });
    assert.equal(f.effects(), 0);
  }
});

test("a1_fence repository routes cancellation, undeploy, delete and Copy through admission", async () => {
  const f = fixture();
  assert.deepEqual(await f.repo.cancelAppDeployPreflight(f.appId, { deployToken: "old" }), { cancelled: false });
  assert.deepEqual(await f.repo.cancelAppDeployPreflight(f.appId, { deployToken: f.token }), { cancelled: true });
  await assert.rejects(f.repo.undeployApp(f.appId), { code: "lifecycle_conflict" });
  Object.assign(f.state.apps[0], { fc_status: null, fc_function_name: null });
  await assert.rejects(f.repo.deleteApp(f.appId), { code: "lifecycle_conflict" });
  assert.equal(await f.repo.updateApp(f.appId, { copyDeploymentConfirmed: true }), null);
  assert.deepEqual(f.operations, ["cancel_app_deploy_preflight", "cancel_app_deploy_preflight", "undeploy", "delete", "confirm_app_copy_deployment"]);
  assert.equal(f.effects(), 0);
  assert.ok(!f.calls.some(c => ["delete", "insert", "update"].includes(c.op)));
});

test("a1_fence confirmed deployment commits, rejected preparation records a failed attempt", async () => {
  const success = fixture("verified");
  await success.finalize();
  assert.deepEqual(success.operations, ["write", "ready", "domain", "recheck"]);
  assert.deepEqual(success.results, ["succeeded"]);
  const rejected = fixture("before");
  await assert.rejects(rejected.finalize(), { providerOutcome: "not_written" });
  assert.deepEqual(rejected.operations, []);
  assert.deepEqual(rejected.results, ["failed"]);
});

for (const container of [false, true]) {
  test(`a1_fence rejects ${container ? "missing container image" : "image on ZIP"} before claiming finalize`, async () => {
    const f = fixture(undefined, container);
    await assert.rejects(f.finalize(container ? {} : { image: "registry.invalid/app:unused" }), {
      code: "validation_failed", statusCode: 400,
    });
    assert.equal(f.effects(), 0);
    assert.deepEqual(f.results, []);
    assert.equal(f.state.apps[0].fc_status, "awaiting_build");
    assert.equal(f.state.apps[0].deploy_token, f.token);
    assert.equal(f.state.app_lifecycle_operations[0].in_flight, false);
    assert.ok(!f.calls.some(c => c.op === "update"));
  });
}

test("a1_resources active first deploy carries the same FC name from upload to verified origin", async () => {
  for (const [mode, name] of [["legacy", "original_fn"], ["app_code", "a-k7m2q9vx4n8p"], ["environment_code", "e-k7m2q9vx4n8p"]]) {
    const f = fixture("verified");
    Object.assign(f.state.apps[0], { function_naming_mode: mode, fc_status: null,
      fc_function_name: mode === "legacy" ? name : null });
    const started = await f.start();
    assert.equal(started.ossObjectName, mode === "environment_code"
      ? "env-deployments/00000000-0000-4000-8000-000000000002/" + f.attempt + "/code.zip"
      : appOssObjectName(f.appId, f.attempt));
    assert.equal(f.state.apps[0].fc_function_name, name);
    await f.finalize();
    assert.equal(f.consumed(), started.ossObjectName);
    assert.deepEqual(f.operations, ["deploy", "write", "ready", "domain", "recheck"]);
    assert.deepEqual(f.results, ["succeeded"]);
  }
});

test("a1_resources checks log placement and reserves name before any provider write", async () => {
  const drift = fixture("log-drift");
  await assert.rejects(drift.finalize(), { code: "log_binding_conflict" });
  assert.equal(drift.effects(), 0);
  assert.equal(drift.state.apps[0].fc_status, "awaiting_build");
  const conflict = fixture("reserved");
  await assert.rejects(conflict.finalize(), { code: "function_binding_conflict" });
  assert.equal(conflict.effects(), 0);
  assert.equal(conflict.state.apps[0].fc_status, "awaiting_build");
});

test("a1_fence database reservation under the deploy generation precedes provider effects", async t => {
  const values = { APPS_DB_ADMIN_URL: "postgres://admin-a/postgres", APPS_DB_APP_URL: "postgres://runtime-a",
    APPS_RDS_INSTANCE_ID: "db-a", APPS_RDS_REGION: "cn-hangzhou" };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  for (const reason of ["database", undefined]) {
    const f = fixture(reason);
    f.state.apps[0].type = "data_app";
    if (reason) await assert.rejects(f.finalize(), { code: "app_environment_unavailable" });
    else await f.finalize();
    assert.ok(f.operations.includes("reserve_environment_database"));
    assert.equal(f.effects(), reason ? 0 : 1);
  }
});

test("a1_resources an archive pin conflict blocks upload", async () => {
  const f = fixture("archive");
  f.state.apps[0].fc_status = null;
  await assert.rejects(f.start(), { code: "app_environment_unavailable" });
});

test("a1_resources storage env uses the pinned file prefix and original App ID", async t => {
  const prior = process.env.APP_SECRETS_ENCRYPTION_KEY;
  t.after(() => {
    delete process.env.APPS_CLOUD_API_URL;
    if (prior === undefined) delete process.env.APP_SECRETS_ENCRYPTION_KEY;
    else process.env.APP_SECRETS_ENCRYPTION_KEY = prior;
  });
  process.env.APPS_CLOUD_API_URL = "https://api.invalid";
  process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString("base64");
  const f = fixture("verified");
  Object.assign(f.state.apps[0], { function_naming_mode: "environment_code", fc_status: null, fc_function_name: null });
  await f.start();
  await f.finalize();
  assert.deepEqual(f.operations, ["deploy", "pin-files", "write", "ready", "domain", "recheck"]);
});

test("A2 finalize reuses credentials through redeploy and failed FC writes, rejects drift and revocation", async t => {
  const prior = process.env.APP_SECRETS_ENCRYPTION_KEY;
  t.after(() => {
    delete process.env.APPS_CLOUD_API_URL;
    if (prior === undefined) delete process.env.APP_SECRETS_ENCRYPTION_KEY;
    else process.env.APP_SECRETS_ENCRYPTION_KEY = prior;
  });
  process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString("base64");
  function enabled() {
    const f = fixture("verified");
    f.state.app_secret_mode[0].enabled = true;
    return f;
  }
  const partial = enabled();
  await partial.finalize();
  assert.deepEqual(partial.state.app_secrets.map(r => r.kind), ["cron_signing_key"]);
  process.env.APPS_CLOUD_API_URL = "https://api.invalid";
  const first = enabled();
  await first.finalize();
  const running = first.writes[0];
  const secrets = first.state.app_secrets;
  assert.equal(secrets.length, 3);
  assert.ok(secrets.every(r => r.encryption_version === 2));
  for (const reason of ["same", "failed", "drift", "revoked", "missing", "foreign", "late-revocation"]) {
    const f = enabled();
    await f.serving({ ...running }, structuredClone(secrets));
    if (reason === "failed") f.state.failWrite = true;
    if (reason === "drift") f.state.serving.TEAMCLU_ACTION_TOKEN = "different";
    if (reason === "revoked") f.state.app_secrets[0].revoked_at = "now";
    if (reason === "missing") f.state.app_secrets.pop();
    if (reason === "foreign") f.state.app_secrets[0].app_environment_id = f.attempt;
    if (reason === "late-revocation") f.state.revokeBeforeWrite = true;
    const before = JSON.stringify(f.state.app_secrets);
    if (reason === "same") await f.finalize();
    else if (reason === "failed") await assert.rejects(f.finalize(), { providerOutcomeUnknown: true });
    else await assert.rejects(f.finalize());
    assert.equal(f.writes.length, ["same", "failed"].includes(reason) ? 1 : 0, reason);
    if (reason !== "late-revocation") assert.ok(before === JSON.stringify(f.state.app_secrets));
    for (const write of f.writes) {
      for (const name of ["TEAMCLU_STORAGE_TOKEN", "TEAMCLU_ACTION_TOKEN", "TEAMCLU_CRON_SIGNING_KEY"]) {
        assert.ok(running[name] && running[name] === write[name], name);
      }
    }
  }
});

test("A2 finalize checks the serving receipt after ACK reset and rechecks Caller before FC", async t => {
  const gateway = "00000000-0000-4000-8000-000000000007";
  const id = "00000000-0000-4000-8000-000000000008";
  const secretId = "00000000-0000-4000-8000-000000000009";
  const settings = {
    APP_API_DIRECT_KONG_ENABLED: "true", APP_API_DIRECT_KONG_ADMIN_ORIGIN: DEV_KONG_ADMIN_ORIGIN,
    APP_API_GATEWAY_ENVIRONMENT_ID: gateway, APP_API_KONG_MODE: "static", APP_API_STAGE_ONE_ENABLED: "true",
    APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  };
  for (const [key, value] of Object.entries(settings)) {
    const prior = process.env[key];
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
    process.env[key] = value;
  }
  for (const reason of ["same", "new", "withdrawn", "shadow", "legacy-mode", "drift", "missing", "hash", "shadow-drift",
    "orphan", "late-withdrawal", "late-revocation"]) await t.test(reason, async () => {
    const f = fixture("verified");
    const { state, appId } = f;
    state.app_secret_mode[0].enabled = reason !== "legacy-mode";
    const appEnvironmentId = state.app_environments[0].id;
    const kind = "app_api_caller:" + gateway + ":" + appId + ":v1";
    const password = Buffer.alloc(32, 5).toString("base64url");
    const username = "app-" + id;
    const ciphertext = sealV2({ appId, appEnvironmentId, kind }, secretId, password);
    const revision = "sha256:" + "a".repeat(64);
    state.app_api_callers = [{ id, environment_id: gateway, app_id: appId, app_environment_id: appEnvironmentId,
      username, secret_id: secretId, secret_kind: kind, credential_revision: 1, deployed_revision: null, deployed_attempt_id: null }];
    state.enrollment = reason === "withdrawn" ? null : { id, username, revision: 1, secretKind: kind,
      ciphertext, secretId, appEnvironmentId, encryptionVersion: 2 };
    await f.serving(reason === "new" ? {} : {
      TEAMCLU_DEPLOY_MARKER: "previous", TEAMCLU_INTERNAL_API_USERNAME: username,
      TEAMCLU_INTERNAL_API_PASSWORD: ["drift", "shadow-drift", "legacy-mode"].includes(reason) ? "different" : password,
      TEAMCLU_INTERNAL_API_DEPLOY_REVISION: revision, TEAMCLU_INTERNAL_API_BUILD_REVISION: revision,
    }, [{ id: secretId, app_id: appId, app_environment_id: appEnvironmentId, kind, ciphertext,
      encryption_version: 2, credential_revision: 1, revoked_at: null }]);
    const deployment = state.app_environment_deployments[0];
    const attempt = deployment.verified_id;
    if (reason.startsWith("shadow")) {
      const hash = createHash("sha256").update(Buffer.from(appId.replaceAll("-", ""), "hex")).update(attempt).digest("hex");
      Object.assign(deployment, { generation: 0, source_ref: attempt, idempotency_key: "shadow:" + attempt,
        verified_id: hash.slice(0,32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5") });
    }
    state.app_api_stage_one_deploy_receipts = ["new", "orphan"].includes(reason) ? [] : [{
      app_id: appId, attempt_id: attempt, environment_id: gateway, app_environment_id: appEnvironmentId,
      caller_id: id, caller_revision: 1, app_revision: revision, build_revision: revision,
      caller_ciphertext_hash: reason === "hash" ? "wrong" : createHash("sha256").update(ciphertext).digest("hex"),
      function_name: "managed", provider_function_id: "fn1", provider_deploy_marker: "previous",
      artifact_kind: "fc-zip-checksum", artifact_identity: "123",
    }];
    if (reason === "missing") delete state.serving.TEAMCLU_INTERNAL_API_USERNAME;
    state.dropEnrollmentBeforeWrite = reason === "late-withdrawal";
    state.revokeBeforeWrite = reason === "late-revocation";
    if (["same", "new", "withdrawn", "shadow", "legacy-mode"].includes(reason)) {
      await f.finalize();
      assert.equal(f.writes.length, 1);
      assert.ok(f.writes[0].TEAMCLU_INTERNAL_API_PASSWORD === (reason === "withdrawn" ? undefined : password));
    } else {
      await assert.rejects(f.finalize());
      assert.equal(f.writes.length, 0);
    }
  });
});
