import assert from "node:assert/strict";
import { generateKeyPairSync, createHash } from "node:crypto";
import { test } from "node:test";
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

type Mode = "verified" | "caller-only" | "off" | "unenrolled" | "wrong-password" | "wrong-key" | "surplus-key" | "failed" | "timeout" | "late-timeout" | "missing-status" | "wrong-revision" | "stale-marker" | "wrong-archive";
for (const mode of ["verified", "caller-only", "off", "unenrolled", "wrong-password", "wrong-key", "surplus-key", "failed", "timeout", "late-timeout", "missing-status", "wrong-revision", "stale-marker", "wrong-archive"] satisfies Mode[]) {
  test(`normal App finalize Stage 1 receipt: ${mode}`, async t => {
    const restoreOrigin = installOriginEnv();
    t.after(restoreOrigin);
    const settings = {
      APP_API_STAGE_ONE_ENABLED: mode === "off" ? "false" : "true",
      APP_API_GATEWAY_ENVIRONMENT_ID: environmentId,
      APP_API_STAGE_ONE_PUBLISHER_ENABLED: "false",
      APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 11).toString("base64"),
    };
    for (const [key, value] of Object.entries(settings)) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    }

    let body: any;
    let readbacks = 0;
    let readyBeforeOrigin = false;
    let writes = 0;
    const ops = makeFcOps({
      async getFunction(functionName: string) {
        if (!body) throw { statusCode: 404 };
        readbacks++;
        assert.equal(functionName, body.functionName);
        if (mode === "timeout" || (mode === "late-timeout" && readbacks > 1)) throw Object.assign(new Error(secret), { code: "TimedOut" });
        const env = { ...body.environmentVariables };
        if (mode === "wrong-password") env.TEAMCLU_INTERNAL_API_PASSWORD = "wrong";
        if (mode === "wrong-key") env.TEAMCLU_INTERNAL_API_JWKS = "{}";
        if (mode === "surplus-key") env.TEAMCLU_INTERNAL_API_JWKS = "stale";
        if (mode === "wrong-revision") env.TEAMCLU_INTERNAL_API_DEPLOY_REVISION = "other";
        if (mode === "stale-marker" && readbacks > 1) env.TEAMCLU_DEPLOY_MARKER = "f".repeat(32);
        return { body: {
          ...body, state: mode === "missing-status" && readbacks > 1 ? null : "Active",
          lastUpdateStatus: mode === "missing-status" && readbacks > 1 ? null : mode === "failed" ? "Failed" : "Successful",
          environmentVariables: env, functionId: "synthetic-provider-id", codeChecksum: "1234567890",
          layers: body.layers.map((arn: string) => ({ arn })),
        } };
      },
      async createFunctionWithOptions(request: any) {
        body = request.body;
        writes++;
      },
      async getFunctionCode(functionName: string) {
        assert.equal(functionName, body.functionName);
        return { body: { checksum: mode === "wrong-archive" ? "2345678901" : "1234567890", url: "https://synthetic-short-lived-url.test" } };
      },
    }, { bucket: "fixture", role: "fixture-role", region: "cn-hangzhou" });

    const readerCalls: string[] = [];
    let committed: any;
    const db = appsSupabase({ appInsertDefaults: { app_code: "a-p35cg2kk6bh3", provision_status: "ready" }, appInsertId: appId });
    const baseRpc = db.rpc.bind(db);
    const ciphertext = seal(secretKind, secret);
    db.rpc = async (name, args) => {
      readerCalls.push(name);
      if (name === "app_api_stage_one_deploy_enrollment") {
        assert.deepEqual(args, { p_environment_id: environmentId, p_app_id: appId });
        return { data: {
          caller: mode === "unenrolled" ? null : { id: callerId, username: `app-${callerId}`, revision: 1, ciphertext, secretKind },
          signingKey: ["caller-only", "surplus-key", "unenrolled"].includes(mode) ? null : { teamId, keyId: `${appId}-v1`, revision: 1, publicKeyPem },
        }, error: null };
      }
      if (name === "app_api_stage_one_finalize_deploy") {
        committed = args;
        const { data } = await db.from("apps").update(args.p_deployment).eq("id", appId).select("*").single();
        await baseRpc("finish_app_lifecycle", { p_operation_id: args.p_operation_id, p_token: args.p_token });
        return { data, error: null };
      }
      return baseRpc(name, args);
    };
    const repo = appsRepo(db, {
      readAppOriginSecurity: async () => ({ status: "protected", internetUrlDisabled: true, customDomainAuth: "jwt", httpsOnly: false, driftFields: [] }),
      readRuntimeCatalog: async () => ({ candidates: [{ arn: "acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3", region: "cn-hangzhou", compatibleRuntime: ["custom.debian10"], teamcluDeployable: "teamcluDeployable" }], sourceStatus: { officialLayers: { complete: true } } }),
      startDeploy: (input: any) => startDeploy({ mintUploadUrl: async () => "https://oss.test/put" }, input),
      finalizeDeploy: (input: any) => finalizeDeploy({ readOriginAuth: () => ORIGIN_CONFIG, fcOps: {
        ensureFunction: ops.ensureFunction.bind(ops),
        waitUntilReady: ops.waitUntilReady.bind(ops),
        ensureHttpTrigger: async () => ({ internetUrlDisabled: true }),
        ensureCustomDomain: async (_name, host) => {
          readyBeforeOrigin = readbacks === 1;
          return `http://${host}`;
        },
      } }, input),
    });
    const app = await repo.createApp({ teamId: "team-1", name: "App", type: "static_web", localOnly: true });
    const preflight = await repo.preflightAppDeploy(app.id, { revision, declaration });
    await repo.deployApp(app.id, { revision, declaration, gitCommitSha, preflightToken: preflight.token });
    const finish = () => repo.finalizeDeploy(app.id, { revision, declaration, gitCommitSha, deployToken: preflight.token });
    if (["verified", "caller-only", "off", "unenrolled"].includes(mode)) {
      const live = await finish();
      assert.equal(live.fcStatus, "live");
      assert.equal(live.gitCommitSha, gitCommitSha);
      assert.equal(JSON.stringify(live).includes(secret), false);
      if (mode === "verified" || mode === "caller-only") {
        assert.ok(readyBeforeOrigin);
        assert.equal(readbacks, 2);
        assert.equal(body.environmentVariables.TEAMCLU_INTERNAL_API_USERNAME, `app-${callerId}`);
        assert.ok(body.environmentVariables.TEAMCLU_INTERNAL_API_PASSWORD === secret, "must inject original v1 password");
        assert.equal(body.environmentVariables.TEAMCLU_INTERNAL_API_DEPLOY_REVISION, gitCommitSha);
        assert.equal(body.environmentVariables.TEAMCLU_INTERNAL_API_BUILD_REVISION, revision);
        assert.equal(committed.p_attempt_id, preflight.attemptId);
        assert.equal(committed.p_function_name, body.functionName);
        assert.equal(committed.p_evidence.deployMarker, body.environmentVariables.TEAMCLU_DEPLOY_MARKER);
        assert.equal(committed.p_evidence.artifactIdentity, "1234567890");
        assert.equal(committed.p_caller.ciphertextHash, createHash("sha256").update(ciphertext).digest("hex"));
        const commitText = JSON.stringify(committed);
        assert.ok(!commitText.includes(secret) && !commitText.includes(ciphertext) &&
          !commitText.includes(publicKeyPem) && !commitText.includes("synthetic-short-lived-url.test"));
        if (mode === "verified") {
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
    } else {
      await assert.rejects(finish, (error: any) =>
        error.code === "stage_one_deploy_unverified" && !JSON.stringify(error).includes(secret));
      assert.equal(committed, undefined);
      assert.equal(readerCalls.includes("finish_app_lifecycle"), mode !== "timeout" && mode !== "late-timeout");
      const failed = await repo.getApp(app.id);
      assert.equal(failed.fcStatus, "deploy_error");
      assert.equal(JSON.stringify(failed).includes(secret), false);
    }
    assert.equal(writes, 1);
    assert.equal(readerCalls.includes("app_api_stage_one_deploy_enrollment"), mode !== "off");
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
