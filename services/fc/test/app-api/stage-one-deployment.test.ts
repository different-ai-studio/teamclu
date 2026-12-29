import assert from "node:assert/strict";
import { generateKeyPairSync, createHash } from "node:crypto";
import { test } from "node:test";
import { DEV_KONG_ADMIN_ORIGIN } from "../../src/lib/app-api/direct-kong-admin.js";
import { createApp } from "../../src/app.js";
import { makeFcOps } from "../../src/lib/app-platform/aliyun/fc.js";
import { finalizeDeploy, startDeploy } from "../../src/lib/provisioning/app-deploy.js";
import { seal } from "../../src/lib/provisioning/app-secrets.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";
import { ORIGIN_CONFIG, installOriginEnv } from "../fixtures/apps-origin-auth/config.js";

const appId = "76af539e-5341-4e96-bda7-6c8dacf2b092";
const environmentId = "11111111-1111-4111-8111-111111111111";
const callerId = "22222222-2222-4222-8222-222222222222";
const teamId = "33333333-3333-4333-8333-333333333333";
const secretKind = `app_api_caller:${environmentId}:${appId}:v1`;
const secret = Buffer.alloc(32, 47).toString("base64url");
const gitCommitSha = "b".repeat(40);
const revision = "sha256:" + "a".repeat(64);
const publicKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString();
const declaration = { build: { kind: "node", output: ".output" }, start: {
  fcRuntime: "custom.debian10", command: ["/opt/nodejs20/bin/node"], args: ["server/index.mjs"], port: 9000, layers: ["Nodejs20:3"],
} };

const modes = [
  "default", "default-off", "default-unbound", "default-empty", "verified", "caller-only", "off", "unenrolled", "wrong-password", "wrong-key", "surplus-key", "failed",
  "timeout", "late-timeout", "read-unavailable", "missing-status", "wrong-revision", "stale-marker", "wrong-archive",
  "admin-revoked", "receipt-conflict", "missing-upload", "previous-upload", "flag-changed", "registry", "qa-allowed", "qa-blocked", "qa-narrowed", "qa-expanded", "qa-empty", "loss-before-commit", "loss-after-commit", "loss-wrong-receipt",
  "zip-null-status", "deadline-preclaim", "deadline-provider", "deadline-origin", "deadline-receipt", "deadline-failure-cleanup", "deadline-unenrolled", "deadline-off",
] as const;
for (const mode of modes) {
  test(`normal App finalize Stage 1 receipt: ${mode}`, async t => {
    const restoreOrigin = installOriginEnv();
    t.after(restoreOrigin);
    const allowedAtStart = ["registry", "qa-allowed", "qa-narrowed"].includes(mode);
    const excludedAtStart = ["qa-blocked", "qa-empty", "qa-expanded"].includes(mode);
    const automatic = mode.startsWith("default");
    const settings = {
      APP_API_DIRECT_KONG_ENABLED: automatic && mode !== "default-unbound" ? "true" : undefined,
      APP_API_DIRECT_KONG_ADMIN_ORIGIN: automatic ? DEV_KONG_ADMIN_ORIGIN : undefined,
      APP_API_KONG_MODE: automatic ? "registry" : mode === "registry" ? "registry" : "static",
      APP_API_KONG_TEAM_ALLOWLIST: automatic ? undefined : teamId,
      APP_API_STAGE_ONE_ENABLED: ["default-off", "off", "deadline-off"].includes(mode) ? "false" : "true",
      APP_API_GATEWAY_ENVIRONMENT_ID: environmentId,
      APP_API_STAGE_ONE_PUBLISHER_ENABLED: "false",
      APP_API_STAGE_ONE_APP_ALLOWLIST: allowedAtStart ? appId
        : mode === "qa-empty" ? "" : excludedAtStart ? teamId : undefined,
      APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 11).toString("base64"),
    };
    for (const [key, value] of Object.entries(settings)) {
      const previous = process.env[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
      t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    }

    let body: any;
    let readbacks = 0;
    let readyBeforeOrigin = false;
    let enteredHold!: () => void;
    let releaseHold!: () => void;
    const holdEntered = new Promise<void>(resolve => { enteredHold = resolve; });
    const held = new Promise<void>(resolve => { releaseHold = resolve; });
    let writes = 0;
    const uploadUrls = new Map<string, string>();
    const uploaded = new Set<string>([`apps/${appId}/code.zip`]);
    const ops = makeFcOps({
      async getFunction(functionName: string) {
        if (!body) throw { statusCode: 404 };
        readbacks++;
        assert.equal(functionName, body.functionName);
        if (mode === "deadline-provider") {
          enteredHold();
          await held;
        }
        if (mode === "timeout" || (mode === "late-timeout" && readbacks > 1)) throw Object.assign(new Error(secret), { code: "TimedOut" });
        if (mode === "read-unavailable") throw new Error(secret);
        const env = { ...body.environmentVariables };
        if (mode === "wrong-password") env.TEAMCLU_INTERNAL_API_PASSWORD = "wrong";
        if (mode === "wrong-key") env.TEAMCLU_INTERNAL_API_JWKS = "{}";
        if (mode === "surplus-key") env.TEAMCLU_INTERNAL_API_JWKS = "stale";
        if (mode === "wrong-revision") env.TEAMCLU_INTERNAL_API_DEPLOY_REVISION = "other";
        if (mode === "stale-marker" && readbacks > 1) env.TEAMCLU_DEPLOY_MARKER = "f".repeat(32);
        return { body: {
          ...body, state: mode === "zip-null-status" || (mode === "missing-status" && readbacks > 1) ? null : "Active",
          lastUpdateStatus: mode === "zip-null-status" || (mode === "missing-status" && readbacks > 1) ? null : mode === "failed" || mode === "deadline-failure-cleanup" ? "Failed" : "Successful",
          environmentVariables: env, functionId: "synthetic-provider-id",
          codeChecksum: mode === "wrong-archive" ? "2345678901" : "1234567890",
          layers: body.layers.map((arn: string) => ({ arn })),
        } };
      },
      getFunctionWithOptions(functionName: string) { return this.getFunction(functionName); },
      async createFunctionWithOptions(request: any) {
        writes++;
        if (!uploaded.has(request.body.code.ossObjectName)) {
          throw Object.assign(new Error("provider archive details"), { code: "NoSuchKey" });
        }
        body = request.body;
        if (mode === "zip-null-status") {
          return { body: { functionName: body.functionName, functionId: "synthetic-provider-id", codeChecksum: "1234567890", environmentVariables: body.environmentVariables } };
        }
      },
    }, {
      bucket: "fixture", role: "fixture-role", region: "cn-hangzhou",
      async readArchiveChecksum(key) {
        if (!uploaded.has(key)) throw new Error("private provider archive details");
        return "1234567890";
      },
    });

    const readerCalls: string[] = [];
    let committed: any;
    const db = appsSupabase({ appInsertDefaults: { app_code: "a-p35cg2kk6bh3", provision_status: "ready" }, appInsertId: appId });
    if (mode === "deadline-failure-cleanup") {
      const from = db.from.bind(db);
      db.from = table => {
        const query = from(table);
        if (table !== "apps") return query;
        const { update } = query;
        query.update = (patch: any) => {
          if (patch.fc_status !== "deploy_error") return update(patch);
          const pending = update({ ...patch, deploy_token: null, deploy_started_at: null });
          const complete = pending.then.bind(pending);
          pending.then = (resolve: any, reject: any) => {
            enteredHold();
            return held.then(() => complete(resolve, reject));
          };
          return pending;
        };
        return query;
      };
    }
    const baseRpc = db.rpc.bind(db);
    const ciphertext = seal(secretKind, secret);
    const commit = async (args: any) => {
      const { data } = await db.from("apps").update(args.p_deployment).eq("id", appId).select("*").single();
      await db.from("app_api_stage_one_deploy_receipts").insert({
        operation_id: args.p_operation_id, attempt_id: args.p_attempt_id, environment_id: args.p_environment_id,
        app_id: appId, app_revision: args.p_deployment.deployed_revision, build_revision: args.p_build_revision,
        function_name: args.p_function_name, provider_function_id: args.p_evidence.functionId,
        provider_deploy_marker: mode === "loss-wrong-receipt" ? "f".repeat(32) : args.p_evidence.deployMarker,
        artifact_kind: args.p_evidence.artifactKind, artifact_identity: args.p_evidence.artifactIdentity,
      });
      await baseRpc("finish_app_lifecycle", { p_operation_id: args.p_operation_id, p_token: args.p_token });
      return data;
    };
    db.rpc = async (name, args) => {
      readerCalls.push(name);
      if (automatic && name === "app_api_default_allowed") {
        assert.deepEqual(args, { p_environment_id: environmentId, p_app_id: appId });
        return { data: mode === "default", error: null };
      }
      if (name === "app_api_registry_allowed") {
        assert.deepEqual(args, { p_environment_id: environmentId, p_app_id: appId, p_team_allowlist: [teamId] });
        return { data: true, error: null };
      }
      if (name === (automatic ? "app_api_default_deploy_enrollment" : mode === "registry" ? "app_api_registry_deploy_enrollment" : "app_api_stage_one_deploy_enrollment")) {
        assert.deepEqual(args, { p_environment_id: environmentId, p_app_id: appId, ...(mode === "registry" ? { p_team_allowlist: [teamId] } : {}) });
        return { data: {
          caller: ["default-empty", "unenrolled", "deadline-unenrolled"].includes(mode) ? null : { id: callerId, username: `app-${callerId}`, revision: 1, ciphertext, secretKind },
          signingKey: ["caller-only", "surplus-key", "default-empty", "unenrolled", "deadline-unenrolled"].includes(mode) ? null : { teamId, keyId: `${appId}-v1`, revision: 1, publicKeyPem },
        }, error: null };
      }
      if (name === "app_api_stage_one_finalize_deploy") {
        if (mode === "receipt-conflict") return {data:null,error:{code:'PT409'}};
        if (mode === "admin-revoked") return {data:null,error:{code:'PT403'}};
        committed = args;
        if (mode === "deadline-receipt") {
          enteredHold();
          await held;
        }
        if (mode === "loss-before-commit") return { data: null, error: { code: "" } };
        const data = await commit(args);
        if (mode === "loss-after-commit" || mode === "loss-wrong-receipt") throw new Error("response lost");
        return { data, error: null };
      }
      return baseRpc(name, args);
    };
    const repo = appsRepo(db, {
      readAppOriginSecurity: async () => ({ status: "protected", internetUrlDisabled: true, customDomainAuth: "jwt", httpsOnly: false, driftFields: [] }),
      readRuntimeCatalog: async () => ({ candidates: [{ arn: "acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3", region: "cn-hangzhou", compatibleRuntime: ["custom.debian10"], teamcluDeployable: "teamcluDeployable" }], sourceStatus: { officialLayers: { complete: true } } }),
      startDeploy: (input: any) => startDeploy({ mintUploadUrl: async key => {
        const url = `https://oss.test/${key}?signature=fixture`;
        uploadUrls.set(url, key);
        return url;
      } }, input),
      finalizeDeploy: (input: any) => finalizeDeploy({ readOriginAuth: () => ORIGIN_CONFIG, fcOps: {
        ensureFunction: ops.ensureFunction.bind(ops),
        waitUntilReady: ops.waitUntilReady.bind(ops),
        ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
        ensureCustomDomain: async (_name, host) => {
          readyBeforeOrigin = readbacks === 1;
          if (["deadline-origin", "deadline-unenrolled", "deadline-off"].includes(mode)) {
            enteredHold();
            await held;
          }
          return `http://${host}`;
        },
      } }, input),
    });
    const app = await repo.createApp({ teamId: "team-1", name: "App", type: "static_web", localOnly: true });
    const source = { revision, declaration, ...(mode === "off" ? { gitCommitSha } : {}) };
    const reserve = async () => {
      const preflight = await repo.preflightAppDeploy(app.id, source);
      const started = await repo.deployApp(app.id, { ...source, preflightToken: preflight.token });
      return { preflight, started };
    };
    let previous: Awaited<ReturnType<typeof reserve>> | undefined;
    if (mode === "previous-upload") {
      previous = await reserve();
      const { data: active } = await db.from("app_lifecycle_operations").select("*").eq("token", previous.preflight.token).single();
      await baseRpc("finish_app_lifecycle", { p_operation_id: active.id, p_token: active.token });
      await db.from("apps").update({ fc_status: "deploy_error", deploy_token: null }).eq("id", app.id);
    }
    const { preflight, started } = await reserve();
    const expectedKey = ["default-off", "default-unbound", "default-empty", "off", "deadline-off"].includes(mode) || excludedAtStart ? `apps/${appId}/code.zip` : `apps/${appId}/deploys/${preflight.attemptId}/code.zip`;
    assert.equal(started.ossObjectName, expectedKey);
    if (previous) {
      const oldKey = uploadUrls.get(previous.started.presignedPut!)!;
      assert.notEqual(oldKey, expectedKey);
      uploaded.add(oldKey);
    } else if (mode !== "missing-upload") {
      uploaded.add(uploadUrls.get(started.presignedPut!)!);
    }
    if (mode === "flag-changed") process.env.APP_API_STAGE_ONE_ENABLED = "false";
    if (mode === "qa-narrowed") process.env.APP_API_STAGE_ONE_APP_ALLOWLIST = teamId;
    if (mode === "qa-expanded") process.env.APP_API_STAGE_ONE_APP_ALLOWLIST = appId;
    if (mode === "deadline-preclaim") {
      const runtimeInfo = repo.getAppRuntimeInfo.bind(repo);
      repo.getAppRuntimeInfo = async (...args) => {
        enteredHold();
        await held;
        return runtimeInfo(...args);
      };
    }
    const { data: beforeFinalize } = await db.from("apps").select("deploy_started_at").eq("id", appId).single();
    const finish = () => repo.finalizeDeploy(app.id, { ...source, deployToken: preflight.token });
    if (["default", "default-off", "default-unbound", "default-empty", "verified", "caller-only", "off", "unenrolled", "flag-changed", "loss-after-commit", "registry", "qa-allowed", "qa-blocked", "qa-narrowed", "qa-empty", "zip-null-status"].includes(mode)) {
      const live = await finish();
      assert.equal(live.fcStatus, "live");
      assert.equal(live.gitCommitSha, mode === "off" ? gitCommitSha : null);
      assert.equal(body.code.ossObjectName, expectedKey);
      assert.equal(JSON.stringify(live).includes(secret), false);
      if (["default", "verified", "caller-only", "loss-after-commit", "registry", "qa-allowed", "zip-null-status"].includes(mode)) {
        assert.ok(readyBeforeOrigin);
        assert.equal(readbacks, 2);
        assert.equal(body.environmentVariables.TEAMCLU_INTERNAL_API_USERNAME, `app-${callerId}`);
        assert.ok(body.environmentVariables.TEAMCLU_INTERNAL_API_PASSWORD === secret, "must inject original v1 password");
        assert.equal(body.environmentVariables.TEAMCLU_INTERNAL_API_DEPLOY_REVISION, revision);
        assert.equal(committed.p_deployment.deployed_revision, revision);
        assert.equal(committed.p_deployment.git_commit_sha, null);
        assert.equal(body.environmentVariables.TEAMCLU_INTERNAL_API_BUILD_REVISION, revision);
        assert.equal(committed.p_attempt_id, preflight.attemptId);
        assert.equal(committed.p_function_name, body.functionName);
        assert.equal(committed.p_evidence.deployMarker, body.environmentVariables.TEAMCLU_DEPLOY_MARKER);
        assert.equal(committed.p_evidence.artifactIdentity, "1234567890");
        assert.equal(committed.p_caller.ciphertextHash, createHash("sha256").update(ciphertext).digest("hex"));
        const commitText = JSON.stringify(committed);
        assert.ok(!commitText.includes(secret) && !commitText.includes(ciphertext) &&
          !commitText.includes(publicKeyPem) && !commitText.includes("synthetic-short-lived-url.test"));
        if (mode !== "caller-only") {
          const jwks = JSON.parse(body.environmentVariables.TEAMCLU_INTERNAL_API_JWKS);
          assert.deepEqual(Object.keys(jwks.keys[0]).sort(), ["alg", "e", "kid", "kty", "n", "use"]);
          assert.equal(jwks.keys[0].kid, `${appId}-v1`);
          assert.equal(body.environmentVariables.TEAMCLU_INTERNAL_API_APP_ID, appId);
          assert.equal(body.environmentVariables.TEAMCLU_INTERNAL_API_ISSUER, "teamclu-app-internal-kong");
        } else {
          assert.equal(body.environmentVariables.TEAMCLU_INTERNAL_API_JWKS, undefined);
          assert.equal(committed.p_signing_key, null);
        }
      } else {
        assert.equal(committed, undefined);
        assert.equal(readbacks, 1);
        assert.equal(Object.keys(body.environmentVariables).some(key => key.startsWith("TEAMCLU_INTERNAL_API_")), false);
      }
    } else if (["deadline-preclaim", "deadline-provider", "deadline-origin", "deadline-receipt", "deadline-failure-cleanup"].includes(mode)) {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const api = createApp({ createRepository: () => repo, createAuthRepository: () => ({}) });
      const pending = api.request(`/v1/apps/${appId}/deploy/finalize`, {
        method: "POST",
        headers: { authorization: "Bearer fixture", "content-type": "application/json" },
        body: JSON.stringify({ ...source, deployToken: preflight.token }),
      });
      try {
        await Promise.race([
          holdEntered,
          Promise.resolve(pending).then(response => assert.fail(`finalize returned ${response.status} before entering the hold`)),
        ]);
        t.mock.timers.tick(45_000);
        const response = await Promise.race([
          pending,
          new Promise(resolve => setImmediate(() => resolve("still waiting on the provider"))),
        ]);
        assert.ok(response instanceof Response, "the normal finalize route must respond even while the provider is held");
        assert.equal(response.status, 503);
        const body = await response.text();
        assert.equal(JSON.parse(body).error.code, "stage_one_deploy_outcome_unknown");
        assert.equal(body.includes(secret), false);
        assert.equal(!!committed, mode === "deadline-receipt");
      } finally {
        releaseHold();
        await pending;
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      const { data: state } = await db.from("apps").select("*").eq("id", appId).single();
      const { data: operation } = await db.from("app_lifecycle_operations").select("*").eq("token", preflight.token).single();
      if (mode === "deadline-receipt") {
        assert.equal(state.fc_status, "live");
        assert.equal(operation.status, "succeeded");
      } else if (mode === "deadline-failure-cleanup") {
        assert.equal(state.fc_status, "deploy_error");
        assert.equal(state.deploy_token, null);
        assert.equal(operation.status, "succeeded");
        assert.ok(readerCalls.includes("finish_app_lifecycle"));
      } else {
        const claimed = mode !== "deadline-preclaim";
        assert.equal(state.fc_status, claimed ? "deploying" : "awaiting_build");
        assert.equal(state.deploy_token, preflight.token);
        assert.equal(operation.in_flight, claimed);
        assert.equal(committed, undefined);
      }
      assert.equal(readyBeforeOrigin, mode === "deadline-origin" || mode === "deadline-receipt");
    } else if (mode === "deadline-unenrolled" || mode === "deadline-off") {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const pending = finish();
      try {
        await holdEntered;
        t.mock.timers.tick(45_000);
        const observed = await Promise.race([
          pending,
          new Promise(resolve => setImmediate(() => resolve("still waiting on the provider"))),
        ]);
        assert.equal(observed, "still waiting on the provider");
      } finally {
        releaseHold();
        assert.equal((await pending).fcStatus, "live");
      }
      assert.equal(committed, undefined);
    } else if (mode === "admin-revoked" || mode === "receipt-conflict") {
      const denied = mode === "admin-revoked";
      await assert.rejects(finish, (e: any) => e.code === (denied ? 'app_admin_required' : 'stage_one_deploy_receipt_conflict') &&
        e.statusCode === (denied ? 403 : 409) && /verify.*deployment/i.test(e.message));
      assert.equal(committed, undefined);
      const {data:state} = await db.from("apps").select("*").eq("id", appId).single();
      assert.equal(state.fc_status,'deploy_error');
    } else if (mode === "qa-expanded") {
      await assert.rejects(finish, { code: "stage_one_deploy_archive_conflict" });
      assert.equal(committed, undefined);
    } else {
      const lost = mode === "loss-before-commit" || mode === "loss-wrong-receipt";
      await assert.rejects(finish, (error: any) =>
        error.code === (lost ? "stage_one_deploy_receipt_unknown" : "stage_one_deploy_unverified") &&
          !JSON.stringify(error).includes(secret));
      assert.equal(!!committed, lost);
      const inFlight = ["timeout", "late-timeout", "read-unavailable", "loss-before-commit"].includes(mode);
      const { data: state } = await db.from("apps").select("*").eq("id", appId).single();
      const { data: operation } = await db.from("app_lifecycle_operations").select("*").eq("token", preflight.token).single();
      assert.equal(state.fc_status, inFlight ? "deploying" : mode === "loss-wrong-receipt" ? "live" : "deploy_error");
      if (inFlight) {
        assert.equal(state.deploy_token, preflight.token);
        assert.equal(state.deploy_started_at, beforeFinalize.deploy_started_at);
        assert.equal(operation.in_flight, true);
        assert.equal(operation.status, "pending");
        if (mode === "loss-before-commit") {
          // The delayed transaction can still compare the original token and complete.
          await commit(committed);
          assert.equal((await repo.getApp(appId)).fcStatus, "live");
        }
      }
      assert.equal(JSON.stringify(state).includes(secret), false);
    }
    assert.equal(writes, ["qa-expanded", "deadline-preclaim", "missing-upload", "previous-upload"].includes(mode) ? 0 : 1);
    if (automatic) assert.equal(readerCalls.includes("app_api_default_allowed"), mode !== "default-off" && mode !== "default-unbound");
    if (mode === "registry") assert.ok(readerCalls.includes("app_api_registry_allowed"));
    assert.equal(readerCalls.includes(automatic ? "app_api_default_deploy_enrollment" : mode === "registry" ? "app_api_registry_deploy_enrollment" : "app_api_stage_one_deploy_enrollment"),
      !["default-off", "default-unbound", "off", "deadline-off", "flag-changed", "qa-blocked", "qa-narrowed", "qa-empty", "deadline-preclaim"].includes(mode));
  });
}

test("FC container receipt requires the provider-resolved immutable image digest", async () => {
  const digest = "e".repeat(64);
  const image = `registry.test/app@sha256:${digest}`;
  let body: any;
  let nextDigest = digest;
  const ops = makeFcOps({
    async getFunction(functionName: string) {
      if (!body) throw { statusCode: 404 };
      return { body: {
        ...body, functionName, functionId: "container-provider", state: "Active", lastUpdateStatus: "Successful",
        customContainerConfig: { ...body.customContainerConfig, resolvedImageUri: `registry.test/app@sha256:${nextDigest}` },
      } };
    },
    async createFunctionWithOptions(request: any) { body = request.body; },
  }, { bucket: "fixture", role: "fixture-role", region: "cn-hangzhou" });
  const verify = await ops.ensureFunction("test-container", {
    verifyDeployment: true, image, ossObjectName: "unused",
    env: { TEAMCLU_INTERNAL_API_DEPLOY_REVISION: gitCommitSha },
    declaration: { build: { kind: "container", output: ".", context: ".", dockerfile: "Dockerfile" }, start: { port: 9000 } },
  });
  assert.ok(verify);
  const receipt = await verify(false);
  assert.equal(receipt.artifactKind, "image-sha256");
  assert.equal(receipt.artifactIdentity, digest);
  nextDigest = "f".repeat(64);
  await assert.rejects(verify(false), /readback mismatch/);
});
