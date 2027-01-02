import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";
import { ApiError } from "../../src/lib/http-utils.js";
import { makeFcOps } from "../../src/lib/app-platform/aliyun/fc.js";

const appId = randomUUID(), appEnvironmentId = randomUUID(), attemptId = randomUUID();
const sourcePin = { appId, appEnvironmentId, branch: "test", repositoryId: "github:13", bindingRevision: "4",
  commitSha: "a".repeat(40), treeSha: "b".repeat(40) };
const buildProof = { artifactDigest: "sha256:" + "d".repeat(64) };
const receipt = { appEnvironmentId, attemptId, artifactDigest: buildProof.artifactDigest, releaseId: randomUUID(), status: "live" };
const input = { attemptId, sourcePin, buildProof, gitCommitSha: sourcePin.commitSha, revision: sourcePin.commitSha,
  deployToken: "secret", declaration: { build: { kind: "container" }, start: { port: 8080 } },
  image: "registry.example/project/demo@" + buildProof.artifactDigest };

function setup(state: string) {
  const app = { id: appId, team_id: "team-1", created_by_actor_id: "actor-app-1", slug: "demo" };
  const db = appsSupabase({ sharedState: { apps: [app] } });
  const calls: string[] = [];
  let live = receipt;
  db.rpc = async (name: string, args: any) => {
    calls.push(name);
    assert.equal(args.p_environment, appEnvironmentId);
    assert.equal(name, "environment_release_status");
    return { data: { deploymentReceipt: live, state, attemptId } };
  };
  const ops = {
    read: async (row: any) => {
      Object.assign(row, { deploy_token: state === "succeeded" ? null : "secret", deploy_attempt_id: attemptId, fc_status: state });
      return { operation: { token: "secret", attemptId }, snapshot: { sourcePin }, state };
    },
    rpc: async (action: string, payload: any) => {
      calls.push(action);
      assert.equal(action, "replay");
      assert.match(payload.requestHash, /^[a-f0-9]{64}$/);
      return { ...app, fc_status: "live", deploy_attempt_id: attemptId };
    },
    transition: async (action: string) => { calls.push(action); return app; },
  };
  const service = { ...appsRepo(db).withAppEnvironment(appEnvironmentId),
    deploymentTarget: async () => ({ ops, callerUserId: "user", target: { appId, environmentId: appEnvironmentId } }),
    presentApp: async (row: any) => ({ id: row.id }) };
  return { service, calls, setReceipt: (value: typeof receipt) => { live = value; } };
}

test("replay returns only the exact committed release without another upload or FC write", async () => {
  const { service, calls, setReceipt } = setup("succeeded");
  assert.deepEqual(await service.finalizeDeploy(appId, input), { id: appId, ...receipt });
  assert.deepEqual(calls, ["replay", "environment_release_status"]);
  for (const change of [{ attemptId: randomUUID() }, { appEnvironmentId: randomUUID() }, { artifactDigest: "wrong" }]) {
    setReceipt({ ...receipt, ...change });
    await assert.rejects(service.finalizeDeploy(appId, input), { code: "deploy_outcome_unknown" });
  }
});

test("in-flight retry retains the lock and issues no further writes", async () => {
  const { service, calls } = setup("deploying");
  await assert.rejects(service.finalizeDeploy(appId, input), { code: "deploy_outcome_unknown" });
  assert.deepEqual(calls, []);
});

test("a token alone cannot move a different attempt through failure or cancellation", async () => {
  const { service, calls } = setup("building");
  const foreign = { deployToken: "secret", attemptId: randomUUID() };
  await assert.rejects(service.updateApp(appId, { ...foreign, fcStatus: "deploy_error" }), { code: "deploy_token_mismatch" });
  assert.deepEqual(await service.cancelAppDeployPreflight(appId, foreign), { cancelled: false });
  assert.deepEqual(calls, []);
});

test("FC checksum and code location use the same sealed object, never the staging key", async () => {
  const key = 'app-releases/' + appId + '/' + attemptId + '/' + 'f'.repeat(64) + '/code.zip';
  let written: any;
  const calls: unknown[] = [];
  const ops = makeFcOps({
    getFunction: async () => { throw { statusCode: 404 }; },
    getFunctionWithOptions: async () => { throw { statusCode: 404 }; },
    createFunctionWithOptions: async (request: any) => {
      written = request.body.code;
      return { body: { functionName: "demo", functionId: "fixture", codeChecksum: "123" } };
    },
  }, { bucket: "stage", role: "role", region: "cn-hangzhou",
    readArchiveChecksum: async (name, _signal, bucket) => { calls.push([bucket, name]); return "123"; } });
  const args = { ossObjectName: key, ossBucketName: "stage", archiveEvidence: {
    kind: "zip" as const, locator: "oss://stage/" + key, versionId:"v1", size: 10, crc64:"123", digest:"sha256:" + "a".repeat(64) }, env: {}, verifyDeployment: true,
    declaration: { build: { kind: "node" as const, output: "." },
      start: { fcRuntime: "custom.debian10", command: ["node"], args: ["index.js"], layers: [], port: 8080 } } };
  await ops.ensureFunction("demo", args);
  assert.deepEqual(calls, [["stage", key]]);
  assert.equal(written.ossBucketName, "stage");
  assert.equal(written.ossObjectName, key);
  assert.equal(written.checksum, "123");
  await assert.rejects(ops.ensureFunction("demo", { ...args, ossBucketName: "wrong" }));
});

test("scoped ZIP from preflight through live and GET uses only sealed evidence and rechecks authorization", async t => {
  const { createHash } = await import("node:crypto");
  const { setAppPlatformForTests } = await import("../../src/lib/app-platform/index.js");
  const { createFakeAppPlatform } = await import("../fixtures/app-platform/fake.js");
  const initial = randomUUID(), region = "cn-hangzhou", code = "e-k7m2q9vx4n8p", marker = "a".repeat(32);
  const config = { ALIYUN_ACCOUNT_ID: "123", APPS_REGION: region, APPS_OSS_BUCKET: "stage",
    APPS_CLOUD_API_URL: "", AUTH_BASE_URL: "https://api.test",
    APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    APPS_PUBLIC_DOMAIN: "apps.test" };
  for (const [k,v] of Object.entries(config)) {
    const saved = process.env[k];
    t.after(() => { if (saved === undefined) delete process.env[k]; else process.env[k] = saved; });
    process.env[k] = v;
  }
  const app = { id: appId, org_id: randomUUID(), slug: "demo", name: "test", app_code: "a-k7m2q9vx4n8p", team_id: "team-1",
    created_by_actor_id: "actor-app-1", infra_profile: null, type: "static_web", function_naming_mode: "app_code",
    default_environment_id: initial, default_work_environment_id: initial, multi_environment_enabled_at: "2026-01-01",
    fc_function_name: "a-k7m2q9vx4n8p", fc_region: region, oss_bucket: null, provision_status: "ready",
    git_remote_url: "https://github.com/example/demo.git", deploy_attempt_id: randomUUID() };
  const priorDeployment = randomUUID();
  let baseline: "initial" | "success" | "lost" | undefined;
  let previouslyServing: string | null = null;
  let publisherId: string | undefined;
  const secrets: any[] = [];
  const db = appsSupabase({ sharedState: { apps: [app], app_secrets: secrets, app_secret_mode: [{ singleton: true, enabled: true }],
    app_environment_deployments: [{ environment_id: appEnvironmentId, verified_id: priorDeployment,
      generation: "1", idempotency_key: priorDeployment, source_ref: sourcePin.commitSha }],
    app_environment_migrations: [{ app_id: appId, phase: "active", initial_environment_id: initial }],
    app_environments: [initial, appEnvironmentId].map(id => ({ id, app_id: appId, lifecycle: "active" })) } });
  const calls: string[] = [];
  const { installOriginEnv } = await import("../fixtures/apps-origin-auth/config.js");
  const { finalizeDeploy } = await import("../../src/lib/provisioning/app-deploy.js");
  t.after(installOriginEnv());
  let providerCase: "create" | "update" | "timeout" | "scoped" | undefined;
  let manifest: unknown, gateway: unknown, functionBody: any;
  const { attempt } = (await import("../app-api/scoped-observer-fixture.js")).scopedObserverFixture();
  const identityDigest = "sha256:" + "7".repeat(64);
  let expired = false;
  let op: any, secret: any, state = "", pinned = false, revoked = false, claimError = "";
  const stage = () => "env-deployments/" + appEnvironmentId + "/" + op.attemptId + "/code.zip";
  const sealed = () => "app-releases/" + appId + "/" + op.attemptId + "/" + "f".repeat(64) + "/code.zip";
  let recover = false, mismatchedAudit = false, corruptZip = false;
  const original = () => ({kind: "zip" as const, locator: "oss://stage/" + sealed(), versionId: "v1", crc64: "123", size: 10, digest: buildProof.artifactDigest});
  const sibling = () => sealed().replace("f".repeat(64), "a".repeat(64));
  const recovered = () => ({...original(), locator: "oss://stage/" + sibling(), versionId: "v3"});
  const {platform} = createFakeAppPlatform({ region });
  const endpoint = "https://hello.cn-hangzhou-vpc.fcapp.run";
  let admin = true, canDeploy = true;
  let c1 = false, rejectCreate = "";
  let recoveryVariables: unknown;
  let c1Hash: string, c1Evidence: unknown, c1Entry: unknown, interrupt = true;
  let alias: string | null = null;
  let attached = false;
  setAppPlatformForTests(() => ({platform: { ...platform, objectStore: { ...platform.objectStore, releaseArchives: {
    bucket: "stage", region,
    async prepare(account, key) {
      assert.equal(account, "123");
      assert.equal(key, stage());
      calls.push("sign");
      return "https://stage.invalid/" + key;
    },
    async seal(args) {
      assert.equal(args.key, stage());
      if (corruptZip) throw new ApiError(422, "invalid_deploy_artifact", "Invalid archive");
      await args.beforeWrite();
      calls.push("copy");
      return original();
    },
    async resolve(args) {
      assert.deepEqual(args.artifact, original());
      if (!recover) return original();
      await args.beforeWrite();
      return recovered();
    },
  } } }}));
  t.after(() => setAppPlatformForTests(null));
  db.rpc = async (name: string, args: any) => {
    const live = state === "succeeded";
    const projection = { environment_code: code, auth_rules: [], deploy_token: live || state === "failed" ? null : op?.token,
      deploy_attempt_id: op?.attemptId, fc_status: live ? "live" : ["awaiting_build", "deploying"].includes(state) ? state : "not_deployed",
      function_naming_mode: "environment_code", fc_function_name: code, fc_endpoint: null };
    const bindings: any[] = pinned ? [{ purpose: "artifact", external_id: "stage", account_id: "123", region,
      subpath: "env-deployments/" + appEnvironmentId + "/", is_exclusive: true, resource_locator: "oss:stage",
      generation: "1", infra_profile: null }] : [];
    if (baseline) {
      Object.assign(projection, { fc_endpoint: endpoint, deployed_type: "static_web", runtime: "node", start_spec: declaration.start });
      if (baseline !== "initial" || attached) bindings.push({ purpose: "trigger", external_id: "trigger", resource_locator: "trigger:trigger",
        evidence: { functionName: code }, account_id: "123", region, generation: "1", infra_profile: null, is_exclusive: true });
    }
    if (live || baseline || previouslyServing) for (const [purpose, external_id] of [["function_address", code], ["function", "fixture"]]) {
      bindings.push({ purpose, external_id, evidence: { functionName: code }, account_id: "123", region,
        resource_locator: purpose + ":" + external_id, generation: "1", infra_profile: null, is_exclusive: true });
    }
    const resources = { app: { id: appId, org_id: app.org_id, slug: app.slug, app_code: app.app_code, infra_profile: null,
      function_naming_mode: "environment_code", fc_function_name: code, fc_region: region, oss_bucket: null },
      code, environmentId: appEnvironmentId, initial: baseline === "initial", generation: "1", bindings, currentDeploymentId: live ? op.attemptId : baseline ? priorDeployment : previouslyServing };
    if (baseline && name === "read_fc_mode") return { data: "legacy" };
    if (baseline && name === "fc_baseline") {
      const { p_step: step, p_input: body } = args;
      calls.push("baseline-" + step);
      assert.deepEqual(args.p_fence, op);
      assert.equal(body.entry.checksum, "456");
      assert.equal(body.entry.versionId, step === "publish" ? null : "6");
      assert.equal(body.artifact.crc64, "123");
      assert.ok(!JSON.stringify(body).includes("TEAMCLU_DEPLOY_MARKER"));
      if (step === "publish") {
        assert.equal(state, "awaiting_build");
        publisherId = body.publisherId;
        assert.notEqual(publisherId, op.operationId);
        c1Hash = body.requestHash;
        state = "deploying";
      }
      assert.equal(body.publisherId, publisherId);
      assert.equal(body.requestHash, c1Hash);
      if (step !== "verified") return { data: { phase: step } };
      assert.ok(attached && alias === "6");
      if (baseline === "lost") throw Error("lost baseline verified ACK");
      return { data: { variables: [], envDeployedAt: new Date().toISOString(), fcCandidate: {
        ...body.policy, from: "6", servingDeploymentId: priorDeployment, endpoint, triggerId: "trigger",
      } } };
    }
    if (c1 && name === "fc_candidate") {
      const { p_step: step, p_input: body } = args;
      calls.push(step);
      if (step === "candidate") c1Evidence = body.evidence;
      if (step === "claim") {
        c1Hash = body.requestHash;
        state = "deploying";
        return { data: { variables: [], envDeployedAt: new Date().toISOString(), fcCandidate: {
          ...body.policy, from: null, servingDeploymentId: null, endpoint: null, triggerId: null,
        } } };
      }
      return { data: { state: step === "latest" ? "write" : step === "reserve" ? "reserved" : step, versionId: body.versionId } };
    }
    if (baseline && name === "fc_alias_dispatch") {
      assert.deepEqual(args.p_fence, op);
      assert.equal(args.p_hash, c1Hash);
      calls.push("alias-" + args.p_step);
      return { data: { operationId: op.operationId, generation: op.generation, phase: "claimed",
        markerDigest: args.p_digest, rejected: false, dispatched: args.p_step === "dispatched" } };
    }
    if (c1 && name === "fc_alias_dispatch") {
      calls.push("recover");
      assert.equal(args.p_hash, c1Hash);
      assert.deepEqual(args.p_fence, op);
      return { data: { kind: "deploy", generation: "1", operationId: op.operationId, versionOperationId: op.operationId,
        targetDeploymentId: op.attemptId, phase: "verified", from: null, to: "7", entry: c1Entry, evidence: c1Evidence, variables: recoveryVariables } };
    }
    if (c1 && name === "fc_switch") {
      if (args.p_step === "not_written") {
        assert.equal(args.p_input.requestHash, c1Hash);
        assert.equal(args.p_input.revision, sourcePin.commitSha);
        state = "failed";
      }
      if (args.p_step === "verified") c1Entry = args.p_input.entry;
      calls.push(args.p_step);
      if (args.p_step !== "finish") return { data: { phase: args.p_step } };
      if (interrupt) { interrupt = false; throw Error("lost transaction"); }
      assert.equal(args.p_input.functionBinding.triggerId, "trigger");
      assert.equal(args.p_input.deployment.fc_endpoint, baseline ? endpoint : "https://test");
      state = "succeeded";
      return { data: { operationId: op.operationId, generation: "1", from: baseline ? "6" : null, to: "7",
        observedAt: new Date().toISOString(), servingDeploymentId: op.attemptId } };
    }
    if (name === "environment_operation") {
      if (args.p_action === "replay" && live) return { data: { ...app, ...projection } };
      assert.equal(args.p_environment, appEnvironmentId);
      if (revoked) return { error: {code: "PT403"} };
      if (args.p_action === "read") return { data: { operation: op, projection, revision: "v", branch: "test", state,
        snapshot: op && {sourcePin, fcRelease: c1, fcRequestHash: c1Hash, configRevision: null, archiveAttemptId: op.attemptId} } };
      if (args.p_action === "list") return { data: { items: [] } };
      assert.equal(args.p_input.attemptId, op.attemptId);
      switch (args.p_action) {
        case "assert": return { data: true };
        case "upload": state = "uploading"; return { data: true };
        case "uploaded": state = "awaiting_build"; return { data: { ...app, ...projection } };
        case "buildFailed": calls.push("buildFailed"); state = "failed"; return { data: true };
        case "claim":
          calls.push("claim");
          if (claimError === "rejected") return { error: { code: "PT409" } };
          if (claimError === "lost") throw Error("connection lost after claim");
          state = "deploying";
          return { data: { variables: [], envDeployedAt: new Date().toISOString() } };
        case "finish": calls.push(args.p_input.status); state = args.p_input.status;
          gateway = args.p_input.gateway;
          return { data: { ...app, ...projection, fc_status: "live" } };
      }
    }
    if (name === (c1 ? "begin_fc_release" : "begin_environment_release")) {
      assert.deepEqual(args.p_input.sourcePin, sourcePin);
      state = "reserved";
      op = { appId, environmentId: appEnvironmentId, generation: "1", operationId: randomUUID(),
        token: args.p_input.token, attemptId: args.p_input.attemptId };
      return { data: op };
    }
    if (name === "can_direct_deploy") {
      assert.deepEqual(args,{p_user:"user",p_app:appId,p_environment:appEnvironmentId});
      return {data:canDeploy};
    }
    if (name === "environment_service") return { data: { level: admin ? "admin" : "write", projection, resources } };
    if (name === "read_environment_deploy_target" || name === "read_app_environment_resources") return { data: resources };
    if (name === "reserve_environment_storage") { pinned = true; return { data: null }; }
    if (name === "assert_environment_fence" || name === "reserve_environment_function") return { data: null };
    if (name === "release_archive_binding") {
      if (args.p_recovery !== null) {
        assert.deepEqual(args.p_recovery, recovered());
        calls.push("audit");
        if (mismatchedAudit) return {data: {artifact: {...original(), versionId: "unexpected"}}};
      }
      return {data: {artifact: recover ? original() : null}};
    }
    if (name === "app_api_b1_deployment") {
      calls.push("enrollment");
      assert.deepEqual(args.p_fence, op);
      assert.equal(args.p_release, receipt.releaseId);
      assert.deepEqual(args.p_recovery, recovered());
      if (providerCase === "scoped") {
        return { data: { teamId: attempt.teamId, releaseId: receipt.releaseId, manifest, manifestDigest: "sha256:" + "2".repeat(64), configRef: null,
          callers: [], providers: [{ binding: { ...attempt.target, appId, appEnvironmentId }, key: attempt.targetPublicKey }],
          identityDigest } };
      }
      return { error: { code: "PT409" } };
    }
    if (name === "seal_release_inputs") {
      calls.push("seal");
      manifest = args.p_manifest;
      assert.equal(args.p_manifest.artifact.locator, "oss://stage/" + sealed());
      return { data: { releaseId: receipt.releaseId } };
    }
    if (name === "environment_runtime_secret") {
      if (args.p_candidate) secret = { ...args.p_candidate, app_id: appId, app_environment_id: appEnvironmentId,
        kind: args.p_kind, credential_revision: 1, encryption_version: 2, revoked_at: null };
      return { data: secret ?? null };
    }
    if (name === "environment_release_status") return { data: { state: expired ? "expired" : state, startedAt: null, attemptId: op.attemptId,
      deploymentReceipt: live ? { ...receipt, attemptId: op.attemptId } : undefined } };
    assert.fail(name);
  };
  t.mock.method(globalThis, "fetch", async () => Response.json({ name: "test", commit: { sha: sourcePin.commitSha, id: sourcePin.commitSha } }));
  const repo = appsRepo(db, { appStorage: { verifyBucket: async () => {} }, startDeploy: () => assert.fail("legacy upload"),
    appFunctionExists: async () => false,
    readAppFunction: async () => functionBody ?? ({ functionName: code, functionId: "fixture", codeChecksum: "123",
      environmentVariables: { TEAMCLU_DEPLOY_MARKER: marker, TEAMCLU_APP_ENVIRONMENT_ID: appEnvironmentId, TEAMCLU_APP_ID: appId },
      functionArn: "acs:fc:cn-hangzhou:123:functions/" + code }),
    finalizeDeploy: async (sent: any) => {
      calls.push("fc");
      assert.equal(sent.ossBucketName, "stage");
      assert.equal(sent.ossObjectName, recover ? sibling() : sealed());
      assert.deepEqual(sent.archiveEvidence, original());
      if (providerCase === "scoped" || c1) {
        const ops = makeFcOps({
          async getFunction() {
            if (!functionBody) throw { statusCode: 404 };
            return { body: functionBody };
          },
          async getFunctionWithOptions() {
            if (!functionBody) throw { statusCode: 404, code: "FunctionNotFound" };
            return { body: functionBody };
          },
          async updateFunctionWithOptions(name: string, request: any) {
            calls.push("update-code");
            assert.equal(name, code);
            assert.equal(alias, "6");
            assert.ok(attached);
            functionBody = { ...functionBody, ...request.body, codeChecksum: "123",
              layers: request.body.layers.map((arn: string) => ({ arn })) };
            return { body: functionBody };
          },
          async createFunctionWithOptions(request: any) {
            calls.push("dispatch");
            if (rejectCreate) throw Object.assign(Error("rejected"), {
              statusCode: 400, name: "ClientError", code: "InvalidArgument",
              data: { Code: "InvalidArgument", Message: rejectCreate },
            });
            functionBody = { ...request.body, functionName: code, functionId: "fixture", codeChecksum: "123",
              functionArn: "acs:fc:cn-hangzhou:123:functions/" + code, state: "Active", lastUpdateStatus: "Successful",
              layers: request.body.layers.map((arn: string) => ({ arn })) };
            return { body: functionBody };
          },
        }, { bucket: "stage", region, role: "role", readArchiveChecksum: async (key, _signal, _bucket, physical) => {
          assert.deepEqual(physical, { versionId: "v3", size: 10 });
          assert.equal(key, sibling());
          calls.push("crc");
          return "123";
        } });
        return finalizeDeploy({ fcOps: { ...ops, setMinInstances: undefined, readHttpTriggerId: async () => "trigger",
          ensurePrivateOrigin: async () => endpoint, ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
          ensureCustomDomain: async (_, domain) => "http://" + domain } }, sent);
      }
      if (providerCase) {
        const existing = providerCase === "update";
        const write = async () => {
          calls.push("dispatch");
          throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
        };
        const fcOps = makeFcOps({
          getFunction: async () => {
            if (!existing) throw { statusCode: 404 };
            return { body: { functionName: code, functionId: "fixture",
              functionArn: "acs:fc:cn-hangzhou:123:functions/" + code } };
          },
          createFunctionWithOptions: write, updateFunctionWithOptions: write,
        }, { bucket: "stage", region, role: "role",
          readArchiveChecksum: async () => {
            calls.push("crc");
            if (existing) throw Error("missing object");
            return providerCase === "timeout" ? "123" : undefined;
          } });
        return finalizeDeploy({ fcOps }, { ...sent, resources: {
          ...sent.resources, functionId: existing ? "fixture" : null,
        } });
      }
      return { providerOutcome: "confirmed", triggerId: "trigger", fcEndpoint: "https://example.invalid",
        deploymentEvidence: { functionId: "fixture", artifactKind: "fc-zip-checksum", artifactIdentity: "123", deployMarker: marker } };
    },
  }).withAppEnvironment(appEnvironmentId);
  let current = sourcePin;
  const service = { ...repo, isAppCreator: async () => true, resolveBuildSource: async () => current,
    resolveAppCallerPermissionForApp: async () => ({level: "admin", callerUserId: "user"}),
    getAppRuntimeInfo: async () => ({ originSecurity: { driftFields: [] }, currentDeployment: null,
      deploymentContract: { region }, sourceStatus: { officialLayers: { complete: true } }, capabilities: [] }),
    presentApp: async () => ({ id: appId }) };
  const declaration = { build: { kind: "node" }, start: { args: [], command: ["./run"], fcRuntime: "custom.debian10", layers: [], port: 8080 } };
  const draft = { sourcePin, declaration, revision: sourcePin.commitSha, gitCommitSha: sourcePin.commitSha };
  const reservation = await service.preflightAppDeploy(appId, draft);
  assert.deepEqual(reservation.sourcePin, sourcePin);
  const prepare = { ...draft, preflightToken: reservation.token, attemptId: reservation.attemptId };
  revoked = true;
  await assert.rejects(service.deployApp(appId, prepare), {statusCode: 403});
  revoked = false;
  await assert.rejects(service.deployApp(appId, { ...prepare, sourcePin: { ...sourcePin, bindingRevision: "6" } }), { code: "revision_mismatch" });
  await assert.rejects(service.deployApp(appId, { ...prepare, sourcePin: { ...sourcePin, appEnvironmentId: initial } }), { statusCode: 400 });
  const started = await service.deployApp(appId, prepare);
  assert.equal(started.ossObjectName, stage());
  assert.equal(started.attemptId, reservation.attemptId);
  await assert.rejects(service.deployApp(appId, prepare), { code: "deploy_in_progress" });
  const hash = (s: string) => "sha256:" + createHash("sha256").update(s).digest("hex");
  const finish = { ...draft, deployToken: started.deployToken, attemptId: started.attemptId,
    buildProof: { ...buildProof, buildInputDigest: hash("inputs"), treeSha: sourcePin.treeSha,
      commitSha: sourcePin.commitSha, declarationDigest: hash(JSON.stringify(declaration)), migrationDigest: hash("[]") } };
  current = { ...sourcePin, commitSha: "c".repeat(40) };
  await assert.rejects(service.finalizeDeploy(appId, finish), { code: "artifact_conflict" });
  assert.deepEqual(calls, ["sign", "buildFailed"]);
  current = sourcePin;
  async function nextAttempt() {
    op = undefined;
    state = "";
    const next = await service.preflightAppDeploy(appId, draft);
    const upload = await service.deployApp(appId, { ...draft, preflightToken: next.token, attemptId: next.attemptId });
    return { ...finish, deployToken: upload.deployToken, attemptId: upload.attemptId };
  }
  await t.test("a bad ZIP ends only the new attempt and permits a corrected deploy of the same commit", async sub => {
    calls.length = 0;
    previouslyServing = priorDeployment;
    sub.after(() => { previouslyServing = null; corruptZip = false; });
    const bad = await nextAttempt();
    corruptZip = true;
    await assert.rejects(service.finalizeDeploy(appId, bad), { statusCode: 422, code: "invalid_deploy_artifact" });
    assert.deepEqual(calls, ["sign", "buildFailed"]);
    assert.equal(state, "failed");
    const { data: existing } = await db.rpc("read_app_environment_resources", {});
    assert.equal(existing.currentDeploymentId, priorDeployment);
    corruptZip = false;
    calls.length = 0;
    const next = await service.preflightAppDeploy(appId, draft);
    assert.notEqual(next.attemptId, bad.attemptId);
    const upload = await service.deployApp(appId, { ...draft, preflightToken: next.token, attemptId: next.attemptId });
    const good = { ...bad, deployToken: upload.deployToken, attemptId: upload.attemptId };
    assert.deepEqual(await service.finalizeDeploy(appId, good), { id: appId, ...receipt, attemptId: good.attemptId });
    assert.deepEqual(calls, ["sign", "copy", "seal", "claim", "fc", "succeeded"]);
  });
  await t.test("mismatched recovery acknowledgement stops before claim and FC", async () => {
    calls.length = 0;
    recover = mismatchedAudit = true;
    const upload = await nextAttempt();
    await assert.rejects(service.finalizeDeploy(appId, upload), { code: "artifact_conflict" });
    assert.deepEqual(calls, ["sign", "seal", "audit", "buildFailed"]);
    recover = mismatchedAudit = false;
  });
  let upload = await nextAttempt();
  claimError = "rejected";
  await assert.rejects(service.finalizeDeploy(appId, upload),
    {code: "app_environment_conflict"});
  assert.equal(calls.at(-1), "buildFailed");
  // Exercise an independent lost claim. A transport error must leave its lock intact.
  calls.length = 0;
  claimError = "lost";
  upload = await nextAttempt();
  await assert.rejects(service.finalizeDeploy(appId, upload),
    {code: "deploy_outcome_unknown"});
  assert.deepEqual(calls, ["sign", "copy", "seal", "claim"]);
  claimError = "";
  for (const mode of ["create", "update"] as const) {
    await t.test(mode + " missing sealed checksum fails once before dispatch and permits preflight", async () => {
      providerCase = mode;
      calls.length = 0;
      upload = await nextAttempt();
      await assert.rejects(service.finalizeDeploy(appId, upload), { code: "archive_unverified", providerOutcome: "not_written" });
      assert.deepEqual(calls, ["sign", "copy", "seal", "claim", "fc", "crc", "failed"]);
      assert.equal(state, "failed");
      const next = await service.preflightAppDeploy(appId, draft);
      assert.notEqual(next.attemptId, upload.attemptId);
    });
  }
  await t.test("timeout after FC dispatch keeps the lock", async () => {
    providerCase = "timeout";
    calls.length = 0;
    upload = await nextAttempt();
    await assert.rejects(service.finalizeDeploy(appId, upload), { code: "deploy_outcome_unknown" });
    assert.deepEqual(calls, ["sign", "copy", "seal", "claim", "fc", "crc", "dispatch"]);
    assert.equal(state, "deploying");
    await assert.rejects(service.preflightAppDeploy(appId, draft), { code: "deploy_in_progress" });
  });
  providerCase = undefined;
  await t.test("B1 checks enrollment after claim and before FC, committing only a verified scoped receipt", async sub => {
    const flags = { APP_API_B1_ENABLED: "true", APP_API_SCOPED_KONG_ENABLED: "true", APP_API_DIRECT_KONG_ENABLED: "true",
      APP_API_B1_DATABASE_URL: "postgres://unused/local", APP_API_SCOPED_EVIDENCE_TOKEN: Buffer.alloc(32, 7).toString("base64url") };
    for (const [key, value] of Object.entries(flags)) {
      const previous = process.env[key];
      sub.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
      process.env[key] = value;
    }
    calls.length = 0;
    recover = true;
    const candidate = await nextAttempt();
    await assert.rejects(service.finalizeDeploy(appId, candidate), { code: "app_runtime_identity_unverified" });
    assert.deepEqual(calls, ["sign", "seal", "audit", "claim", "enrollment", "failed"]);
    assert.equal(state, "failed");
    providerCase = "scoped";
    calls.length = 0;
    const approved = await nextAttempt();
    await service.finalizeDeploy(appId, approved);
    assert.deepEqual(calls, ["sign", "seal", "audit", "claim", "enrollment", "fc", "enrollment", "crc",
      "enrollment", "dispatch", "succeeded"]);
    const variables = functionBody.environmentVariables;
    assert.equal(variables.TEAMCLU_INTERNAL_API_ATTEMPT_ID, approved.attemptId);
    assert.deepEqual(gateway, { identityDigest, releaseId: receipt.releaseId, recovery: recovered(),
      receipt: { functionId: "fixture", artifactKind: "fc-zip-checksum", artifactIdentity: "123",
        deployMarker: variables.TEAMCLU_DEPLOY_MARKER } });
    functionBody = undefined;
    providerCase = undefined;
  });
  calls.length = 0;
  upload = await nextAttempt();
  recover = true;
  const published = await service.finalizeDeploy(appId, upload);
  assert.deepEqual(published, { id: appId, ...receipt, attemptId: upload.attemptId });
  assert.deepEqual(calls, ["sign", "seal", "audit", "claim", "fc", "succeeded"]);
  const detail = await service.getApp(appId, { includeOriginSecurity: false });
  assert.equal(detail.deployProgress.attemptId, upload.attemptId);
  assert.deepEqual(detail.deploymentReceipt, { ...receipt, attemptId: upload.attemptId });
  assert.equal(detail.canManageDeployment, true);
  assert.equal(detail.canDeploy,true);
  admin=false;
  const writer=await service.getApp(appId,{includeOriginSecurity:false});
  assert.equal(writer.canManageDeployment,false);
  assert.equal(writer.canDeploy,true);
  canDeploy=false;
  assert.equal((await service.getApp(appId,{includeOriginSecurity:false})).canDeploy,false);
  admin=true;
  canDeploy=true;
  for (const phase of ["reserved","uploading","awaiting_build","building"]) {
    state = phase;
    expired = true;
    const stale = await service.getApp(appId, { includeOriginSecurity: false });
    assert.equal(stale.deployProgress.phase, "failed", phase);
    assert.equal(stale.deployProgress.startedAt, null);
    assert.equal(stale.deploymentReceipt, undefined);
    const previous = op.attemptId;
    const next = await service.preflightAppDeploy(appId, draft);
    assert.notEqual(next.attemptId, previous);
  }
  await t.test("C1 private ZIP switches once and exact replay never rewrites FC", async sub => {
    for (const [key,value] of Object.entries({
      GITEA_OWNER: "test", GITEA_TOKEN: "fixture", GITEA_URL: "https://git.example",
      APPS_FC_ORIGIN_MODE: "private-trigger-jwt",
    })) {
      const before = process.env[key];
      sub.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
      process.env[key] = value;
    }
    Object.assign(app, { git_auth_kind: "gitea_deploy_key", git_remote_url: "git@git.example:test/tc-app-" + appId + ".git" });
    sub.after(() => { sourcePin.repositoryId = "github:13"; });
    sourcePin.repositoryId = "gitea:git.example:13";
    const originalOps = platform.compute.ops;
    platform.compute.ops = options => ({
      ...originalOps(options),
      stableEntry: () => ({
        inspect: async () => ({ latest: 0, stable: null, trigger: attached ? { triggerId: "trigger", endpoint: "https://test",
          qualifier: "stable" as const, policyDigest: "1".repeat(64) } : null }),
        scale: async () => assert.fail("unexpected scale"), attach: async () => { attached = true; },
        verify: async () => {},
      }),
    });
    platform.compute.fcVersions = () => ({
      readServing: async () => functionBody,
      verifySwitchOwner: async (ref, aliasId, publisher) => {
        assert.equal(aliasId, op.operationId);
        assert.equal(publisher, op.operationId);
        assert.equal(ref.versionId, alias);
        calls.push("owned");
      },
      readVersion: async () => functionBody, readStable: async () => alias ? {primary: alias, weighted: []} : null,
      publish: async target => { calls.push("publish"); return { target, versionId: "7" }; },
      switchStable: async (_, intent) => { alias = intent.to; calls.push("switch"); },
      remove: async () => assert.fail(), references: async () => new Set(),
    });
    expired = false;
    // APIG may run on the same Cloud API replica for other apps. The
    // versioned claim must never enroll this release through the B1 RPC.
    // Default Stage One eligibility coexists with the database-issued
    // fcRelease flag for apps with no actual gateway association.
    const previousGateway = process.env.APP_API_GATEWAY_ENVIRONMENT_ID;
    process.env.APP_API_GATEWAY_ENVIRONMENT_ID = randomUUID();
    sub.after(() => {
      if (previousGateway === undefined) delete process.env.APP_API_GATEWAY_ENVIRONMENT_ID;
      else process.env.APP_API_GATEWAY_ENVIRONMENT_ID = previousGateway;
    });
    const oldConfig = process.env.APP_API_APIG_CONFIG;
    sub.after(() => {
      if (oldConfig === undefined) delete process.env.APP_API_APIG_CONFIG;
      else process.env.APP_API_APIG_CONFIG = oldConfig;
    });
    process.env.APP_API_APIG_CONFIG = JSON.stringify({
      gatewayEnvironmentId: randomUUID(), instanceId: "gw", httpApiId: "api", environmentId: "env",
      accountId: "123", region: "cn-hangzhou", domainIds: {},
      privateSuffix: "internal.example", privateDnsVerified: true, quotaVerified: true,
    });
    c1 = true;
    secrets.push(secret);
    calls.length = 0;
    rejectCreate = "The code checksum '124' calculated by server does not match client provided checksum '123'";
    await assert.rejects(service.finalizeDeploy(appId, await nextAttempt()), { code: "archive_unverified" });
    assert.deepEqual(calls.slice(-2), ["dispatch", "not_written"]);
    rejectCreate = "Invalid args";
    calls.length = 0;
    await assert.rejects(service.finalizeDeploy(appId, await nextAttempt()), { code: "function_create_rejected" });
    assert.deepEqual(calls.slice(-2), ["dispatch", "not_written"]);
    rejectCreate = "";
    calls.length = 0;
    const next = await nextAttempt();
    await assert.rejects(service.finalizeDeploy(appId, next), { code: "deploy_outcome_unknown" });
    await assert.rejects(service.finalizeDeploy(appId, { ...next, revision: "wrong" }), { code: "fc_candidate_conflict" });
    assert.deepEqual(calls, ["sign", "seal", "audit", "claim", "fc", "latest", "crc", "dispatch", "reserve",
      "publish", "bound", "candidate", "alias", "switch", "create", "verified", "finish"]);
    calls.length = 0;
    const vars = functionBody.environmentVariables;
    await assert.rejects(service.finalizeDeploy(appId, next), { code: "deploy_outcome_unknown" });
    assert.deepEqual(calls, ["recover"]);
    calls.length = 0;
    recoveryVariables = [{key:"DRAFT", is_secret:false, value:"changed"}];
    await assert.rejects(service.finalizeDeploy(appId, next), { code: "deploy_outcome_unknown" });
    assert.deepEqual(calls, ["recover"]);
    calls.length = 0;
    recoveryVariables = [];
    vars.EXTRA = "changed";
    await assert.rejects(service.finalizeDeploy(appId, next), { code: "deploy_outcome_unknown" });
    assert.deepEqual(calls, ["recover"]);
    delete vars.EXTRA;
    calls.length = 0;
    const live = await service.finalizeDeploy(appId, next);
    assert.deepEqual(live, { id: appId, ...receipt, attemptId: next.attemptId });
    assert.deepEqual(calls, ["recover", "owned", "finish"]);
    calls.length = 0;
    assert.deepEqual(await service.finalizeDeploy(appId, next), live);
    assert.deepEqual(calls, []);

    const previous = structuredClone(functionBody);
    for (const outcome of ["success", "initial", "lost"] as const) {
      const oldBody = { ...structuredClone(previous), codeChecksum: "456" };
      if (outcome === "initial") delete oldBody.environmentVariables.TEAMCLU_APP_ENVIRONMENT_ID;
      await sub.test("adopt existing LATEST before ZIP update: " + outcome, async () => {
        baseline = outcome;
        attached = false;
        alias = null;
        functionBody = structuredClone(oldBody);
        calls.length = 0;
        platform.compute.ops = options => ({
          ...originalOps(options),
          readPrivateOrigin: async () => endpoint,
          stableEntry: () => ({
            inspect: async () => ({ latest: 0, stable: null, trigger: { triggerId: "trigger", endpoint,
              qualifier: attached ? "stable" as const : "LATEST" as const, policyDigest: "1".repeat(64) } }),
            verify: async (plan, versionId) => {
              if (plan.mode === "adopt") {
                assert.equal(plan.checksum, "456");
                assert.ok(["LATEST", "6"].includes(versionId));
              } else assert.equal(versionId, "7");
            },
            scale: async () => assert.fail(),
            attach: async (_, create) => { assert.equal(create, false); attached = true; calls.push("attach"); },
          }),
        });
        platform.compute.fcVersions = () => ({
          readLatestBaseline: async () => ({ checksum: oldBody.codeChecksum, config: oldBody }),
          readServing: async ref => {
            assert.equal(ref.versionId, "6");
            calls.push("read-6");
            return oldBody;
          },
          readVersion: async ref => ref.versionId === "6" ? oldBody : functionBody,
          readStable: async () => alias ? { primary: alias, weighted: [] } : null,
          publish: async (target, publisher, checksum) => {
            assert.equal(checksum, functionBody.codeChecksum);
            assert.equal(publisher, checksum === "456" ? publisherId : op.operationId);
            calls.push("publish-" + checksum);
            return { target, versionId: checksum === "456" ? "6" : "7" };
          },
          switchStable: async (_, intent, checkpoint) => {
            assert.equal(intent.from, alias);
            if (intent.to === "7") await checkpoint!("prepare", "b".repeat(64));
            alias = intent.to;
            calls.push("switch-" + intent.to);
          },
          remove: async () => assert.fail(), references: async () => new Set(),
        });
        const request = await nextAttempt();
        const steps = ["sign", "seal", "audit", "baseline-publish", "publish-456", "baseline-alias",
          "switch-6", "baseline-update", "attach", "baseline-verified"];
        if (outcome === "lost") {
          await assert.rejects(service.finalizeDeploy(appId, request), { code: "deploy_outcome_unknown" });
          assert.deepEqual(calls, steps);
          await assert.rejects(service.finalizeDeploy(appId, request), { code: "deploy_outcome_unknown" });
          assert.deepEqual(calls, [...steps, "alias-read"]);
          assert.equal(state, "deploying");
          assert.equal(alias, "6");
          assert.equal(functionBody.codeChecksum, "456");
          assert.ok(functionBody.environmentVariables.TEAMCLU_DEPLOY_MARKER === oldBody.environmentVariables.TEAMCLU_DEPLOY_MARKER);
        } else {
          const result = await service.finalizeDeploy(appId, request);
          assert.deepEqual(result, { id: appId, ...receipt, attemptId: request.attemptId });
          assert.deepEqual(calls, [...steps, "read-6", "fc", "latest", "crc", "update-code", "reserve", "publish-123",
            "bound", "candidate", "alias", "alias-prepare", "switch-7", "alias-dispatched", "verified", "finish"]);
          assert.equal(alias, "7");
        }
      });
    }
  });
});

test("pilot ZIP uses its explicit initial target through the routes and refuses drift to multi", async t => {
  const { Hono } = await import("hono");
  const { registerApps } = await import("../../src/lib/routes/apps.js");
  const { createHonoRouterAdapter } = await import("../../src/lib/hono-adapter.js");
  const { createHash } = await import("node:crypto");
  const { installOriginEnv } = await import("../fixtures/apps-origin-auth/config.js");
  t.after(installOriginEnv());
  const region = "cn-hangzhou", code = "e-k7m2q9vx4n8p";
  for (const [k,v] of Object.entries({ ALIYUN_ACCOUNT_ID: "123", APPS_REGION: region, APPS_OSS_BUCKET: "stage",
    APPS_CLOUD_API_URL: "", AUTH_BASE_URL: "https://api.test", APPS_PUBLIC_DOMAIN: "apps.test" })) {
    const saved = process.env[k];
    t.after(() => { if (saved === undefined) delete process.env[k]; else process.env[k] = saved; });
    process.env[k] = v;
  }
  t.mock.method(globalThis, "fetch", async () => Response.json({ name: "test", commit: { sha: sourcePin.commitSha } }));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const mode of ["app_code","environment_code"]) {
    const modern = mode === "environment_code";
    const fn = modern ? code : "a-k7m2q9vx4n8p";
    const app: any = { id: appId, org_id: randomUUID(), slug: "demo", name: "test", app_code: "a-k7m2q9vx4n8p", team_id: "team-1",
      created_by_actor_id: "actor-app-1", infra_profile: null, type: "static_web", function_naming_mode: mode,
      default_environment_id: appEnvironmentId, default_work_environment_id: appEnvironmentId, multi_environment_enabled_at: null,
      fc_function_name: fn, fc_region: region, oss_bucket: null, provision_status: "ready", fc_status: "not_deployed",
      git_remote_url: "https://github.com/example/demo.git", deploy_token: null };
    const op: any = { id: randomUUID(), app_id: appId, environment_id: appEnvironmentId, generation: 1,
      kind: "deploy", status: "pending", snapshot: {} };
    const env = { id: appEnvironmentId, app_id: appId, code, lifecycle: "active", frozen: false, protected: false };
    const apps = [app];
    const db = appsSupabase({ sharedState: { apps, app_secret_mode: [{ singleton: true, enabled: false }],
      app_lifecycle_operations: [op], app_env_vars: [], app_secrets: [],
      app_environment_migrations: [{ app_id: appId, phase: "active", initial_environment_id: appEnvironmentId }],
      app_environments: [env] } });
    const prefix = modern ? "env-deployments/" + appEnvironmentId + "/" : "apps/" + appId + "/";
    const writes: string[] = [];
    db.rpc = async (name: string, args: any) => {
      if (name === "read_app_environment_resources") return { data: { app: { id: appId, org_id: app.org_id, slug: app.slug,
        app_code: app.app_code, infra_profile: null, function_naming_mode: mode, fc_function_name: fn, fc_region: region },
        code, environmentId: appEnvironmentId, generation: 1, currentDeploymentId: null,
        bindings: [{ purpose: "artifact", external_id: "stage", account_id: "123", region,
          subpath: prefix, is_exclusive: true, resource_locator: "oss:stage", generation: 1, infra_profile: null }] } };
      if (name === "reserve_environment_deploy") {
        assert.equal(args.p_environment, appEnvironmentId);
        writes.push("reserve");
        assert.equal(args.p_previous, app.deploy_token);
        Object.assign(op, { reserved: true, attempt_id: args.p_attempt, in_flight: false,
          lease_until: new Date(now + 600_000).toISOString() });
        app.deploy_attempt_id = args.p_attempt;
        app.deploy_token = op.token = args.p_token;
        return { data: op.id };
      }
      if (name === "begin_app_lifecycle") return { data: op };
      if (["reserve_environment_storage","assert_environment_fence","reserve_environment_function"].includes(name)) return { data: null };
      if (name === "finalize_environment_deploy") {
        Object.assign(apps[0], args.p_result.deployment);
        return { data: apps[0] };
      }
      if (name === "replay_environment_deploy") return { data: apps[0] };
      assert.fail(name);
    };
    let current = sourcePin;
    const repository = { ...appsRepo(db, { appStorage: { verifyBucket: async () => {} },
      startDeploy: async ({resources}: any) => {
        writes.push("prepare");
        return { fcFunctionName: fn, fcRegion: region, ossObjectName: resources.artifactKey,
          presignedPut: "https://stage.invalid/" + resources.artifactKey };
      },
      finalizeDeploy: async () => {
        writes.push("fc");
        return {providerOutcome: "confirmed", triggerId: "trigger", fcEndpoint: "https://example.invalid"};
      },
      readAppFunction: async () => ({ functionName: fn, functionId: "fixture", codeChecksum: "123",
        functionArn: "acs:fc:cn-hangzhou:123:functions/" + fn }),
    }), resolveBuildSource: async () => current, isAppCreator: async () => true,
      resolveAppCallerPermissionForApp: async () => ({level: "admin", callerUserId: "user"}),
      getAppRuntimeInfo: async () => ({ originSecurity: { driftFields: [] }, currentDeployment: null,
        deploymentContract: { region }, sourceStatus: { officialLayers: { complete: true } }, capabilities: [] }),
      presentApp: async (row: any) => ({ id: appId, fcStatus: row.fc_status }) };
    const api = new Hono();
    registerApps(createHonoRouterAdapter(api, { createRepository: () => repository, createAuthRepository: () => ({}) }));
    async function post(suffix: string, body: object, status: number) {
      const r = await api.request("/v1/apps/" + appId + "/deploy" + suffix + "?appEnvironmentId=" + appEnvironmentId, {
        method: "POST", headers: { authorization: "Bearer fixture", "content-type": "application/json" }, body: JSON.stringify(body) });
      const result = await r.json() as any;
      assert.equal(r.status, status, result.error?.message ?? mode);
      return result;
    }
    const declaration = { build: { kind: "node" }, start: { args: [], command: ["./run"], fcRuntime: "custom.debian10", layers: [], port: 8080 } };
    const draft = { deploymentKind: "pilot", sourcePin, declaration, revision: sourcePin.commitSha, gitCommitSha: sourcePin.commitSha };
    env.protected = true;
    await post("/preflight", draft, 409);
    env.protected = false;
    await post("/preflight", { ...draft, deploymentKind: undefined }, 409);
    assert.deepEqual(writes, []);
    async function phase() {
      const r = await api.request("/v1/apps/" + appId + "?appEnvironmentId=" + appEnvironmentId +
        "&includeOriginSecurity=false", { headers: { authorization: "Bearer fixture" } });
      assert.equal(r.status, 200);
      const detail = await r.json() as any;
      assert.equal(detail.environmentMode, "pilot");
      assert.equal(detail.deployProgress.attemptId, app.deploy_attempt_id);
      assert.equal(detail.deployToken, undefined);
      return detail.deployProgress.phase;
    }
    const lost = await post("/preflight", draft, 200);
    now += 599_999;
    assert.equal(await phase(), "preflight_pending");
    now += 2;
    for (const [status, expected] of [["awaiting_build", "build_or_upload"], ["building", "build_or_upload"],
      ["deploying", "finalizing"], ["unknown", "preflight_pending"]]) {
      app.fc_status = status;
      assert.equal(await phase(), expected);
    }
    app.fc_status = "not_deployed";
    for (const patch of [{ reserved: false }, { in_flight: true }, { attempt_id: randomUUID() },
      { lease_until: new Date(now + 1000).toISOString() }, { lease_until: null }]) {
      const previous = { ...op };
      Object.assign(op, patch);
      assert.equal(await phase(), "preflight_pending");
      Object.assign(op, previous);
    }
    const payload = JSON.parse(Buffer.from(lost.token, "base64url").toString("utf8"));
    for (const invalid of ["invalid", ...[{issuedAt: 1}, {...payload, appId: randomUUID()},
      {...payload, issuedAt: now + 1}].map(value => Buffer.from(JSON.stringify(value)).toString("base64url"))]) {
      app.deploy_token = op.token = invalid;
      assert.equal(await phase(), "preflight_pending");
    }
    app.deploy_token = op.token = lost.token;
    assert.equal(await phase(), "idle");
    assert.equal(app.deploy_token, lost.token);
    assert.equal(op.reserved, true);
    assert.deepEqual(writes, ["reserve"]);
    writes.length = 0;
    const first = await post("/preflight", draft, 200);
    assert.notEqual(first.attemptId, lost.attemptId);
    assert.notEqual(first.token, lost.token);
    assert.equal(await phase(), "preflight_pending");
    assert.deepEqual(first.sourcePin, sourcePin);
    assert.equal(first.deploymentKind, "pilot");
    const prepare = { ...draft, preflightToken: first.token, attemptId: first.attemptId };
    current = { ...sourcePin, bindingRevision: "5" };
    await post("", prepare, 409);
    await post("", { ...prepare, sourcePin: current }, 409);
    current = sourcePin;
    await post("", { ...prepare, attemptId: randomUUID() }, 409);
    assert.deepEqual(writes, ["reserve"]);
    const started = await post("", prepare, 202);
    assert.equal(started.ossObjectName, prefix + (modern ? "" : "deploys/") + first.attemptId + "/code.zip");
    assert.equal(started.deploymentKind, "pilot");
    assert.equal(started.attemptId, first.attemptId);
    const hash = (s: string) => "sha256:" + createHash("sha256").update(s).digest("hex");
    const finish = { ...draft, deployToken: started.deployToken, attemptId: started.attemptId,
      buildProof: { ...buildProof, buildInputDigest: hash("inputs"), treeSha: sourcePin.treeSha,
        commitSha: sourcePin.commitSha, declarationDigest: hash(JSON.stringify(declaration)), migrationDigest: hash("[]") } };
    current = { ...sourcePin, commitSha: "c".repeat(40) };
    await post("/finalize", finish, 409);
    current = sourcePin;
    await post("/finalize", { ...finish, buildProof: { ...finish.buildProof, treeSha: "d".repeat(40) } }, 409);
    assert.deepEqual(writes, ["reserve","prepare"]);
    const live = await post("/finalize", finish, 200);
    assert.equal(live.deploymentKind, "pilot");
    assert.equal(live.status, "live");
    assert.equal(live.appEnvironmentId, appEnvironmentId);
    assert.equal(live.attemptId, first.attemptId);
    assert.deepEqual(live.sourcePin, sourcePin);
    assert.equal(live.releaseId, undefined);
    assert.equal(live.artifactDigest, undefined);
    assert.deepEqual(await post("/finalize", finish, 200), live);
    apps[0].multi_environment_enabled_at = "2026-01-01";
    await post("/preflight", draft, 409);
    await post("", prepare, 409);
    await post("/finalize", finish, 409);
    assert.deepEqual(writes, ["reserve","prepare","fc"]);
  }
});
