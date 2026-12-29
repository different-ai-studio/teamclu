import { finalizeDeploy } from "../../src/lib/provisioning/app-deploy.js";
import { makeFcOps } from "../../src/lib/app-platform/aliyun/fc.js";
import { ORIGIN_CONFIG } from "../fixtures/apps-origin-auth/config.js";

import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createFcCandidate } from "../../src/lib/app-environments/fc-candidate.js";
import { environmentOperations } from "../../src/lib/app-environments/operations.js";
import { sealV2 } from "../../src/lib/provisioning/environment-secrets.js";

const appId = randomUUID(),
  environmentId = randomUUID();
const target = {
  appId,
  environmentId,
  accountId: "123",
  region: "cn-hangzhou",
  functionName: "demo",
  functionId: "id",
};
const env = {
  APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString("base64"),
  APPS_FC_EVIDENCE_KEY: Buffer.alloc(32, 8).toString("base64"),
  APPS_FC_EVIDENCE_KEY_VERSION: "v1",
};
const attempt = () => ({
  appId,
  environmentId,
  operationId: randomUUID(),
  generation: "1",
  token: "token",
  attemptId: randomUUID(),
});
const digest = "sha256:" + "a".repeat(64),
  requestHash = "b".repeat(64);
function release() {
  const source = {
    appId,
    appEnvironmentId: environmentId,
    repositoryId: "gitea:test:1",
    branch: "test",
    bindingRevision: "1",
    commitSha: "1".repeat(40),
    treeSha: "2".repeat(40),
  };
  const artifact = {
    kind: "zip" as const,
    locator: "oss://stage/app-releases/" + appId + "/" + randomUUID() + "/" + "a".repeat(64) + "/code.zip",
    versionId: "original",
    size: 4,
    crc64: "123",
    digest,
  };
  return {
    releaseId: randomUUID(),
    configRef: null,
    manifest: {
      artifact,
      source,
      buildInputDigest: digest,
      declarationDigest: digest,
      migrationDigest: digest,
      configKeys: [],
    },
    recovery: null,
  };
}
function fixture() {
  const events: string[] = [],
    saved = new Map(),
    sealed = release(),
    fence = attempt();
  const row = {
    app_id: appId,
    app_environment_id: environmentId,
    id: "credential",
    kind: "cron_signing_key",
    encryption_version: 2,
    credential_revision: 1,
    revoked_at: null as string | null,
    ciphertext: sealV2(
      { appId, appEnvironmentId: environmentId, kind: "cron_signing_key" },
      "credential",
      "secret",
      env,
    ),
  };
  const admin = {
    from(table: string) {
      return {
        select() {
          return this;
        },
        eq() {
          return this;
        },
        maybeSingle() {
          return {
            data:
              table === "app_secret_mode"
                ? { enabled: true }
                : table === "app_environments"
                  ? { id: environmentId }
                  : row,
          };
        },
      };
    },
    async rpc(name, args) {
      assert.equal(name, "fc_candidate");
      assert.ok(!JSON.stringify(args).includes('"secret"'));
      const { p_step: step, p_input: data, p_fence: f } = args;
      events.push(step);
      const existing = saved.get(f.operationId);
      if (existing && existing.requestHash !== data.requestHash) return { data: null, error: { code: "PT409" } };
      if (step === "reserve" && existing) return { data: existing, error: null };
      const state = {
        requestHash: data.requestHash,
        versionId: data.versionId,
        state: step === "reserve" ? "pending" : step,
      };
      saved.set(f.operationId, state);
      return { error: null, data: step === "reserve" ? { state: "reserved" } : state };
    },
  };
  const ops = environmentOperations(admin, "user", { appId, environmentId, mode: "active" });
  const desired = {
    TEAMCLU_APP_ID: appId,
    TEAMCLU_APP_ENVIRONMENT_ID: environmentId,
    TEAMCLU_CRON_SIGNING_KEY: "secret",
  };
  const config = { environmentVariables: { ...desired, TEAMCLU_DEPLOY_MARKER: "a".repeat(32) } };
  let number = 0;
  const versions = {
    async publish(t, id, crc) {
      events.push("publish");
      assert.equal(crc, "123");
      assert.equal(saved.get(id).state, "pending");
      return { target: t, versionId: String(++number) };
    },
    async readVersion(ref) {
      return { ...target, codeChecksum: "123", ...config };
    },
  };
  const options = {
    ops,
    admin,
    env,
    requestHash,
    release: sealed,
    config,
    desired,
    database: null,
    versions,
    verify: async (ref) => {
      events.push("verify:" + ref.versionId);
    },
  };
  const run = (f = fence, r = sealed) =>
    createFcCandidate({ ...options, release: r }).prepareCandidate(f, target, r.releaseId);
  return { run, events, options, row, fence, saved };
}

test("only the durable reservation winner publishes, unresolved duplicates stay locked, exact replay returns the same version", async () => {
  const f = fixture();
  const results = await Promise.allSettled([f.run(), f.run()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.deepEqual(f.events, ["reserve", "reserve", "publish", "bound", "verify:1", "candidate"]);
  assert.equal((await f.run()).versionId, "1");
  f.options.requestHash = "f".repeat(64);
  await assert.rejects(f.run(), { statusCode: 409 });
  assert.equal(f.events.filter((s) => s === "publish").length, 1);
});

test("new attempts publish separately for reused releases and rebuilds of the same git SHA", async () => {
  const f = fixture();
  assert.equal((await f.run()).versionId, "1");
  assert.equal((await f.run(attempt())).versionId, "2");
  assert.equal((await f.run(attempt(), release())).versionId, "3");
});

test("revocation after publish prevents readiness, a fresh attempt can proceed", async () => {
  const f = fixture();
  f.row.revoked_at = "now";
  await assert.rejects(f.run());
  assert.equal(f.saved.get(f.fence.operationId).state, "bound");
  f.row.revoked_at = null;
  assert.equal((await f.run(attempt())).versionId, "2");
});

test("timeout with no known ID cannot publish again even with a fresh client", async () => {
  const f = fixture();
  f.options.versions.publish = async () => {
    f.events.push("timeout");
    throw Error();
  };
  await assert.rejects(f.run());
  await assert.rejects(f.run());
  assert.deepEqual(f.events, ["reserve", "timeout", "reserve"]);
});

function first(t, failed = false) {
  const mode = process.env.APPS_FC_ORIGIN_MODE;
  process.env.APPS_FC_ORIGIN_MODE = "private-trigger-jwt";
  t.after(() => {
    if (!mode) delete process.env.APPS_FC_ORIGIN_MODE;
    else process.env.APPS_FC_ORIGIN_MODE = mode;
  });
  const { artifact } = release().manifest;
  const attemptId = artifact.locator.split("/")[5];
  const name = "tc-app-" + appId;
  const key = artifact.locator.slice("oss://stage/".length).replace("a".repeat(64), "f".repeat(64));
  const events: string[] = [];
  let body;
  const read = async () => {
    if (!body) throw { statusCode: 404, code: "FunctionNotFound" };
    return { body };
  };
  const fcOps = makeFcOps(
    {
      getFunction: read,
      getFunctionWithOptions: read,
      async createFunctionWithOptions(req) {
        events.push("create");
        assert.equal(req.body.code.ossObjectName, key);
        body = { ...req.body, functionId: "new", codeChecksum: "123", ...(failed && { state: "Failed" }) };
        return { body };
      },
    },
    {
      bucket: "stage",
      region: "east",
      role: "role",
      readArchiveChecksum: async (name, s, b, p) => {
        assert.equal(name, key);
        assert.equal(p.versionId, "recovered");
        events.push("head");
        return "123";
      },
    },
  );
  const input = {
    appId,
    slug: "demo",
    appType: "static_web",
    deploymentEnvironmentId: environmentId,
    requireConfirmedDeployment: true,
    resources: {
      appId,
      environmentId,
      functionName: name,
      account: "123",
      region: "east",
      artifactBucket: "stage",
      artifactKey: "staging",
      bindings: [],
      deploymentAttemptId: attemptId,
      functionId: null,
    },
    fcFunctionName: name,
    ossBucketName: "stage",
    ossObjectName: key,
    archiveEvidence: artifact,
    declaration: {
      build: { kind: "node", output: "." },
      start: {
        fcRuntime: "custom.debian10",
        command: ["node"],
        args: [],
        port: 8080,
        layers: [],
        healthCheckPath: "",
      },
    },
    verifyRuntimeSecrets: async () => {
      events.push("credentials");
    },
    fcCandidate: {
      physicalArchive: { versionId: "recovered", size: 4 },
      beforeWrite: async (config) => {
        assert.ok(config.environmentVariables.TEAMCLU_DEPLOY_MARKER);
        events.push("guard");
      },
      complete: async (evidence) => {
        assert.equal(evidence.functionId, "new");
        events.push("candidate");
        return { target, versionId: "1" };
      },
    },
  };
  return { events, input, run: () => finalizeDeploy({ fcOps, readOriginAuth: () => ORIGIN_CONFIG }, input as any) };
}
test("first ZIP deployment checks the recovered version and returns the candidate without opening a trigger", async (t) => {
  const f = first(t);
  assert.equal((await f.run()).candidate.versionId, "1");
  assert.deepEqual(f.events, ["credentials", "head", "guard", "create", "candidate"]);
});
test("healthCheckPath cannot probe the unqualified origin", async (t) => {
  const f = first(t);
  f.input.declaration.start.healthCheckPath = "/health";
  await assert.rejects(f.run(), { code: "fc_candidate_health_unavailable" });
  assert.deepEqual(f.events, []);
});

test("existing site must have detached LATEST and the expected single stable version before write", async () => {
  const { candidateDeployment } = await import("../../src/lib/app-environments/fc-candidate.js");
  const f = fixture();
  const { accountId: account, region, functionName, functionId } = target;
  const trigger = {
    triggerId: "old",
    endpoint: "https://old.cn-hangzhou-vpc.fcapp.run",
    qualifier: "LATEST" as "LATEST" | "stable",
    policyDigest: "a".repeat(64),
  };
  const alias = { primary: "41", weighted: [] };
  const entry = { inspect: async () => ({ trigger, stable: 0, latest: 0 }), verify: async () => {} };
  const servingDeploymentId = randomUUID();
  const deployment = candidateDeployment({
    ...f.options,
    fence: f.fence,
    resources: {
      appId,
      environmentId,
      functionName,
      functionId,
      account,
      region,
      currentDeploymentId: servingDeploymentId,
      generation: f.fence.generation,
      deploymentAttemptId: f.fence.attemptId,
      bindings: [
        { purpose: "trigger", external_id: "old", is_exclusive: true },
        { purpose: "function", external_id: functionId, is_exclusive: true },
      ],
    } as any,
    plan: {
      servingDeploymentId,
      from: "41",
      triggerId: "old",
      endpoint: trigger.endpoint,
      minInstances: 0,
      login: "none",
      routingDigest: "a".repeat(64),
    },
    entry,
    versions: () => ({ ...f.options.versions, readStable: async () => alias }),
    checkFence: async () => {},
  });
  await assert.rejects(deployment.beforeWrite(f.options.config));
  trigger.qualifier = "stable";
  alias.weighted.push("30");
  await assert.rejects(deployment.beforeWrite(f.options.config));
  alias.weighted = [];
  await deployment.beforeWrite(f.options.config);
  assert.equal(
    (
      await deployment.complete(
        { functionId, artifactKind: "fc-zip-checksum", artifactIdentity: "123", deployMarker: "a".repeat(32) },
        f.options.desired,
      )
    ).versionId,
    "1",
  );
});

test("explicit provider failure prevents publication even for an acknowledged ZIP", async (t) => {
  const f = first(t, true);
  await assert.rejects(f.run(), { code: "provider_outcome_unknown" });
  assert.deepEqual(f.events, ["credentials", "head", "guard", "create"]);
});

test("a changed effective environment leaves the immutable ID bound but not ready", async () => {
  const f = fixture();
  Object.assign(f.options.config.environmentVariables, { EXTRA: "drift" });
  await assert.rejects(f.run());
  assert.equal(f.saved.get(f.fence.operationId).state, "bound");
});

test("a stale deployment generation cannot update LATEST", async () => {
  const { candidateDeployment } = await import("../../src/lib/app-environments/fc-candidate.js");
  const f = fixture();
  assert.throws(() =>
    candidateDeployment({
      ...f.options,
      fence: f.fence,
      resources: {
        appId,
        environmentId,
        generation: "2",
        deploymentAttemptId: f.fence.attemptId,
        bindings: [],
      } as any,
      plan: {
        from: null,
        servingDeploymentId: null,
        triggerId: null,
        endpoint: null,
        minInstances: 0,
        login: "none",
        routingDigest: "a".repeat(64),
      },
      entry: null,
      versions: null,
      checkFence: async () => {},
    }),
  );
});
