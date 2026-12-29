import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { Hono } from "hono";
import { registerApps } from "../../src/lib/routes/apps.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { makeAppsRepo } from "../../src/lib/app-platform/service/apps.js";
import { makeRollbackRepo } from "../../src/lib/app-environments/fc-rollback.js";
import { deploymentHistory } from "../../src/lib/app-environments/releases.js";
import { makeFcVersions } from "../../src/lib/app-platform/aliyun/versions.js";

const userId = randomUUID(), appId = randomUUID(), appEnvironmentId = randomUUID(), deploymentId = randomUUID();
const expectedServingId = randomUUID(), expectedGeneration = "9007199254740993";
const path = `/v1/apps/${appId}/environments/${appEnvironmentId}/deployments/${deploymentId}/rollback`;
const confirmation = { expectedServingId, expectedGeneration, requestId: randomUUID(), reason: "Restore previous version", previewDigest: "a".repeat(64) };
function server(repository: any) {
  const api = new Hono();
  registerApps(createHonoRouterAdapter(api, { createRepository: () => repository, createAuthRepository: () => ({}) }));
  return (body: object, suffix = "") => api.request(path + suffix, { method: "POST", headers: { authorization: "Bearer fixture",
    "content-type": "application/json" }, body: JSON.stringify(body) });
}
test("OpenAPI defines two separate POST operations with strict confirmation", () => {
  const doc = parse(readFileSync(new URL("../../../../docs/openapi/teamclu-api.v1.yaml", import.meta.url), "utf8"));
  const base = "/v1/apps/{appId}/environments/{appEnvironmentId}/deployments/{deploymentId}/rollback";
  assert.equal(doc.paths[base + "-preview"]?.post.operationId, "previewEnvironmentRollback");
  assert.equal(doc.paths[base]?.post.operationId, "rollbackEnvironmentDeployment");
  for (const code of ["rollback_cancelled", "rollback_not_written"])
    assert.ok(doc.paths[base].post.responses["409"].description.includes(code));
  const schema = doc.components.schemas.EnvironmentRollbackConfirmation;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required.sort(), Object.keys(confirmation).sort());
});
test("routes pin all IDs to the path, reject selectors and never cache a confirmation", async () => {
  const target = { appId, appEnvironmentId };
  const request = server({
    previewEnvironmentRollback: async (...args: unknown[]) => args,
    rollbackEnvironmentDeployment: async (...args: unknown[]) => args,
  });
  for (const body of [{}, { ...confirmation, reason: " " }, { ...confirmation, expectedGeneration: 42 },
    { ...confirmation, requestId: "a" }, { ...confirmation, versionId: "42" }, { ...confirmation, reason: "x".repeat(501) }])
    assert.equal((await request(body)).status, 400);
  assert.equal((await request({ appEnvironmentId }, "-preview")).status, 400);
  assert.equal((await request(confirmation, "?userId=" + userId)).status, 400);
  assert.deepEqual(await (await request({}, "-preview")).json(), [target, deploymentId]);
  const res = await request(confirmation);
  assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  assert.deepEqual(await res.json(), [target, deploymentId, confirmation]);
});
function enable(t: any) {
  const old = { ...process.env };
  t.after(() => { process.env = old; });
  Object.assign(process.env, { TEAMCLU_APP_ENVIRONMENT_PILOT_IDS: appId, APPS_FC_ENVIRONMENTS: appId + "/" + appEnvironmentId,
    APPS_FC_ORIGIN_MODE: "private-trigger-jwt", APPS_FC_ROLLBACK_ENABLED: "true" });
}
test("real repository requires admission, verified Admin on each call and a local target", async t => {
  enable(t);
  let code = "PT403";
  const request = server(makeAppsRepo({
    getCurrentUser: async () => ({ data: { user: { id: userId } } }),
    serviceRoleClient: async () => ({ rpc: async (_: string, args: any) => {
      assert.equal(args.p_user, userId);
      assert.equal(args.p_environment, appEnvironmentId);
      return { error: { code } };
    } }),
  }));
  assert.equal((await request({}, "-preview")).status, 403);
  assert.equal((await request(confirmation)).status, 403);
  code = "PT404";
  assert.equal((await request({}, "-preview")).status, 404);
  delete process.env.APPS_FC_ROLLBACK_ENABLED;
  code = "PT403";
  assert.equal((await request(confirmation)).status, 404);
});

test("numeric version config comes from the original function, never LATEST", async () => {
  const target = { appId, environmentId: appEnvironmentId, accountId: "123", region: "east", functionId: "fn", functionName: "demo" };
  const body = { functionId: "fn", functionName: "demo", runtime: "nodejs20", layers: [{ arn: "layer", size: 100 }] };
  const reads: string[] = [];
  const versions = makeFcVersions({ getFunctionWithOptions: async (_, request) => {
    reads.push(request.qualifier);
    return { body };
  } } as any, target);
  assert.deepEqual((await versions.readVersionConfig!({ target, versionId: "42" })).layers, ["layer"]);
  body.functionId = "other";
  await assert.rejects(versions.readVersionConfig!({ target, versionId: "42" }));
  assert.deepEqual(reads, ["42", "42"]);
});
test("history availability is scoped and degraded independently of serving status", async t => {
  enable(t);
  const row = { appEnvironmentId, attemptId: deploymentId, generation: "3", status: "succeeded", serving: false,
    createdAt: new Date().toISOString(), finishedAt: null, releaseId: null, branch: null, gitCommitSha: null, manifestDigest: null, artifactDigest: null };
  let denied = false;
  const page = () => deploymentHistory({ rpc: async name => name === "environment_deployment_history" ?
    { data: { name: "Test", bindingRevision: "4", branch: null, items: [row], nextCursor: null,
      servingAttempt: { ...row, serving: true, attemptId: expectedServingId } } } :
    denied ? { error: { code: "PT403" } } : { data: { [deploymentId]: "available", [expectedServingId]: "serving" } } },
    userId, { appId, appEnvironmentId }, 20, null);
  assert.equal((await page()).items[0].rollbackAvailable, true);
  assert.equal((await page()).servingAttempt?.rollbackAvailable, false);
  denied = true;
  assert.equal((await page()).items[0].rollbackAvailable, false);
});

function fixture() {
  const target = { appId, environmentId: appEnvironmentId, accountId: "123", region: "east", functionId: "fn", functionName: "demo" };
  const fence = { appId, environmentId: appEnvironmentId, operationId: randomUUID(), generation: "9007199254740994", token: null, attemptId: null };
  const receipt = { operationId: fence.operationId, generation: fence.generation, from: "43", to: "42",
    observedAt: new Date().toISOString(), servingDeploymentId: deploymentId };
  const trigger = { endpoint: "https://example", triggerId: "trigger", qualifier: "stable", policyDigest: "f".repeat(64) };
  const config = { environmentVariables: { TEAMCLU_APP_ID: appId, TEAMCLU_APP_ENVIRONMENT_ID: appEnvironmentId, TEAMCLU_DEPLOY_MARKER: "x" },
    runtime: "nodejs20", handler: "index.js", memorySize: 128, cpu: 1, timeout: 60, diskSize: 512, internetAccess: true };
  const digest = "sha256:" + "d".repeat(64);
  function recorded(attemptId: string, versionId: string) {
    const evidence = { target, versionId, attemptId, database: { database: "d", role: "r", schema: "s", instance: "i" },
      ledgerState: "present", ledgerDigest: digest, configRef: "r", keyVersion: "v1", artifactDigest: digest,
      secretRefs: ["cron_signing_key", "database_password"].map(kind => ({ kind, secretId: kind, credentialRevision: 1, gatewayEnvironmentId: null, revoked: false })),
      desiredConfigMac: "1".repeat(64), runtimeConfigMac: "1".repeat(64) };
    const entry = { ...trigger, mode: "stable", target, versionId, login: "none", routingDigest: "e".repeat(64), minInstances: 0, checksum: "123" };
    delete (entry as any).qualifier;
    return { target, versionId, targetDeploymentId: attemptId, entry, evidence, artifactDigest: digest,
      servingVersionId: "43", source: "deploy", status: versionId === "42" ? "retained" : "serving", servingDeploymentId: expectedServingId };
  }
  const selected = recorded(deploymentId, "42"), live = recorded(expectedServingId, "43");
  const state = { alias: "43", writes: 0, claimed: false, committed: false, deny: false, blocked: null as string | null, lose: false,
    loseBegin: false, loseTerminal: false, reserved: false, refused: false, reject: false, failed: false, cancelled: false, drift: false,
    current: structuredClone(selected.evidence), userId, revoked: false };
  const admin = { rpc: async (name: string, a: any) => {
    if (state.deny) return { error: { code: "PT403" } };
    if (name === "fc_rollback") {
      if (state.committed) return { data: { receipt, fence } };
      const replay = state.claimed;
      if (a.p_action === "begin") {
        state.claimed = true;
        if (state.loseBegin) throw Error("lost begin ACK");
      }
      if (a.p_action === "cancel" && !state.reserved) state.cancelled = true;
      if (a.p_action === "not_written") {
        assert.deepEqual(a.p_request.fence, fence);
        assert.equal(a.p_request.markerDigest, "b".repeat(64));
        assert.ok(state.refused);
        state.failed = true;
      }
      if (state.loseTerminal && (state.failed || state.cancelled)) {
        state.loseTerminal = false;
        throw Error("lost terminal ACK");
      }
      if (state.failed || state.cancelled) return { data: { failed: state.failed, cancelled: state.cancelled, fence } };
      return { data: { generation: state.claimed ? fence.generation : expectedGeneration, bindingRevision: "3", servingId: expectedServingId,
        selected, live, reserved: state.reserved, rejectionDigest: state.refused ? "b".repeat(64) : null, blocked: state.blocked, fence: state.claimed ? fence : null, replay } };
    }
    if (name === "fc_alias_dispatch") {
      if (a.p_step === "refused") state.refused = true;
      if (a.p_step === "read") return { data: { ...receipt, phase: "verified", kind: "rollback", entry: selected.entry, evidence: selected.evidence,
        targetDeploymentId: deploymentId, versionOperationId: randomUUID(), dispatched: true } };
      return { data: { operationId: fence.operationId, dispatched: true, markerDigest: a.p_digest, rejected: state.refused } };
    }
    assert.equal(name, "fc_switch");
    if (a.p_step === "alias") state.reserved = true;
    if (a.p_step === "finish") {
      if (state.lose) throw Error("sensitive");
      state.committed = true;
      return { data: receipt };
    }
    return { data: { phase: a.p_step } };
  } };
  const repo = makeRollbackRepo({
    getCurrentUser: async () => ({ data: { user: { id: state.userId } } }), serviceRoleClient: async () => admin,
    resolve: async () => ({
      entry: { inspect: async () => ({ latest: 0, stable: 0, trigger }), verify: async () => { } },
      versions: { readStable: async () => ({ primary: state.alias, weighted: [] }),
        verifySwitchOwner: async () => assert.equal(state.alias, "42"),
        switchStable: async (_, intent, checkpoint) => {
          await checkpoint("prepare", "b".repeat(64));
          state.writes++;
          if (state.reject) {
            if (state.drift) state.alias = "45";
            await checkpoint("rejected", "b".repeat(64));
            throw Error("refused");
          }
          state.alias = intent.to;
        } },
      plan: { ...selected.entry, config }, liveConfig: config,
      capture: async row => {
        if (state.revoked) throw Error("sensitive");
        return row.versionId === "42" ? state.current : live.evidence;
      },
    }),
  } as any);
  return { request: server(repo), state, receipt };
}
async function confirm(request: ReturnType<typeof server>) {
  const res = await request({}, "-preview");
  const preview: any = await res.json();
  assert.equal(preview.allowed, true, JSON.stringify(preview));
  assert.equal(preview.expectedGeneration, expectedGeneration);
  assert.equal(preview.expectedServingId, expectedServingId);
  return { ...confirmation, previewDigest: preview.previewDigest };
}
test("same request replays a lost finish through reads and never writes a second Alias", async t => {
  enable(t);
  const { request, state, receipt } = fixture();
  const input = await confirm(request);
  state.lose = true;
  assert.equal((await request(input)).status, 409);
  assert.equal(state.writes, 1);
  state.lose = false;
  assert.deepEqual(await (await request(input)).json(), receipt);
  assert.deepEqual(await (await request(input)).json(), receipt);
  assert.equal(state.writes, 1);
});
test("preview binds the actor and execution rejects a revoked admin", async t => {
  enable(t);
  const { request, state } = fixture();
  const input = await confirm(request);
  state.userId = randomUUID();
  assert.equal((await request(input)).status, 409);
  state.deny = true;
  assert.equal((await request(input)).status, 403);
  assert.equal(state.writes, 0);
});
for (const change of ["credentials_changed", "ledger_changed", "config_changed", "protected_environment", "version_unavailable", "revoked", "alias"]) {
  test(change + " after preview never switches", async t => {
    enable(t);
    const { request, state } = fixture();
    const input = await confirm(request);
    if (change === "credentials_changed") state.current.secretRefs[0].credentialRevision++;
    else if (change === "ledger_changed") state.current.ledgerDigest = "sha256:" + "b".repeat(64);
    else if (change === "config_changed") state.current.desiredConfigMac = "a".repeat(64);
    else if (change === "revoked") state.revoked = true;
    else if (change === "alias") state.alias = "44";
    else state.blocked = change;
    const preview: any = await (await request({}, "-preview")).json();
    assert.equal(preview.allowed, false);
    assert.equal(preview.recommendation, "ask_agent");
    assert.ok(!JSON.stringify(preview).includes("sensitive"));
    if (!["revoked", "alias"].includes(change)) assert.ok(preview.reasonCodes.includes(change));
    assert.equal((await request(input)).status, 409);
    assert.equal(state.writes, 0);
  });
}

test("production adapter reconstructs the desired static ZIP environment and fences the real A2 row", async t => {
  enable(t);
  const { ORIGIN_ENV } = await import("../fixtures/apps-origin-auth/config.js");
  const { setAppPlatformForTests } = await import("../../src/lib/app-platform/index.js");
  const { createFakeAppPlatform } = await import("../fixtures/app-platform/fake.js");
  const { fcGatewayPolicy } = await import("../../src/lib/apps-vanity.js");
  const { sealV2 } = await import("../../src/lib/provisioning/environment-secrets.js");
  const { createFcEvidenceReader } = await import("../../src/lib/app-environments/fc-evidence.js");
  const region = "cn-hangzhou", functionName = "a-k7m2q9vx4n8p", code = "e-k7m2q9vx4n8p", orgId = randomUUID();
  Object.assign(process.env, ORIGIN_ENV, { ALIYUN_ACCOUNT_ID: "123", APPS_REGION: region, APPS_OSS_BUCKET: "stage",
    APPS_PUBLIC_DOMAIN: "apps.test", APPS_CLOUD_API_URL: "", APP_SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString("base64"),
    APPS_FC_EVIDENCE_KEY: Buffer.alloc(32, 7).toString("base64"), APPS_FC_EVIDENCE_KEY_VERSION: "v1" });
  const target = { appId, environmentId: appEnvironmentId, accountId: "123", region, functionId: "fixture", functionName };
  const app = { id: appId, org_id: orgId, slug: "demo", app_code: functionName, infra_profile: null,
    function_naming_mode: "app_code", fc_function_name: functionName, fc_region: region, oss_bucket: null,
    type: "static_web", deployed_type: "static_web", start_spec: { port: 8080 }, runtime: "zip" };
  const endpoint = "https://fixture.cn-hangzhou-vpc.fcapp.run";
  const trigger = { triggerId: "http", endpoint, qualifier: "stable" as const, policyDigest: "c".repeat(64) };
  const runtime = { ...app, uses_app_code_domain: true, auth_mode: "none", auth_rules: [], auth_scope: null, auth_audience: null,
    app_environment_id: appEnvironmentId, initial_environment_id: appEnvironmentId, multi: true, session_version: "1", fc_status: "live", fc_endpoint: endpoint };
  const policy = fcGatewayPolicy({ id: appId, environmentId: appEnvironmentId, initialEnvironmentId: appEnvironmentId,
    slug: "demo", appCode: functionName, functionNamingMode: "app_code", environmentCode: code, orgId, usesAppCodeDomain: true,
    authMode: "none", authRules: [], authScope: null, authAudience: null, customDomain: null, customDomainVerifiedAt: null });
  const token = "private-credential";
  const secret = { app_id: appId, app_environment_id: appEnvironmentId, id: "credential", kind: "cron_signing_key",
    encryption_version: 2, credential_revision: 1, revoked_at: null as string | null,
    ciphertext: sealV2({ appId, appEnvironmentId, kind: "cron_signing_key" }, "credential", token) };
  const desired = { NODE_ENV: "production", PORT: "8080", TEAMCLU_APP_ID: appId, TEAMCLU_APP_ENVIRONMENT_ID: appEnvironmentId,
    TEAMCLU_CRON_SIGNING_KEY: token, COLOR: "blue" };
  const config = { environmentVariables: { ...desired, TEAMCLU_DEPLOY_MARKER: "a".repeat(32) }, runtime: "nodejs20", handler: "index",
    memorySize: 128, cpu: 1, diskSize: 512, timeout: 60, internetAccess: true };
  const digest = "sha256:" + "d".repeat(64);
  const manifest = { source: { appId, appEnvironmentId, branch: "main", bindingRevision: "3", repositoryId: "gitea:git.example:13",
    commitSha: "a".repeat(40), treeSha: "b".repeat(40) }, buildInputDigest: digest, declarationDigest: digest, migrationDigest: digest,
    configKeys: ["COLOR"], artifact: { kind: "zip", locator: "oss://stage/app-releases/" + appId + "/" + deploymentId + "/" + "f".repeat(64) + "/code.zip",
      versionId: "v1", crc64: "123", digest, size: 10 } };
  const { VPCConfig } = await import("@alicloud/fc20230330");
  const vpcConfig = new VPCConfig({ vpcId: "vpc-current", vSwitchIds: ["vsw-current"], securityGroupId: "sg-current" });
  const role = "acs:ram::123:role/current";
  let drift: Record<string, unknown> = {};
  const readVersionConfig = async ({ versionId }: { versionId: string }) => versionId === "42"
    ? { ...config, role, vpcConfig, ...drift }
    : { ...config, role, vpcConfig: structuredClone(vpcConfig), layers: [],
        environmentVariables: { ...desired, TEAMCLU_DEPLOY_MARKER: "b".repeat(32) } };
  const readVersion = async (ref: { versionId: string }) =>
    ({ ...await readVersionConfig(ref), functionName, functionId: "fixture", codeChecksum: "123" });
  let alias = "43", writes = 0, triggerQualifier = "stable";
  const { platform } = createFakeAppPlatform({ region });
  const original = platform.compute.ops;
  platform.compute.ops = opts => ({ ...original(opts), stableEntry: () => ({
    inspect: async () => ({ latest: 0, stable: 0, trigger }), verify: async () => { }, scale: async () => assert.fail(), attach: async () => assert.fail(),
  }) });
  platform.compute.fcVersions = () => ({
    readVersion, readVersionConfig, readStable: async () => ({ primary: alias, weighted: [] }),
    async switchStable(_, intent, checkpoint) { await checkpoint!("prepare", "a".repeat(64)); alias = intent.to; writes++; },
    publish: async () => assert.fail(), references: async () => new Set(), remove: async () => assert.fail(),
  });
  setAppPlatformForTests(() => ({ platform, reason: null }));
  t.after(() => setAppPlatformForTests(null));
  const fence = { operationId: randomUUID(), appId, environmentId: appEnvironmentId, attemptId: null, token: null, generation: "9007199254740994" };
  let claimed = false;
  const variables = [{ key: "COLOR", is_secret: false, value: "blue" }];
  const admin: any = {
    from(table: string) { return { select() { return this; }, eq() { return this; }, maybeSingle() { return { data: table === "app_secret_mode" ?
      { enabled: true } : table === "app_environments" ? { id: appEnvironmentId } : secret }; } }; },
    rpc: async (name: string, a: any) => {
      if (a.p_action === "begin") claimed = true;
      const generation = claimed ? fence.generation : expectedGeneration;
      if (name === "fc_rollback") return { data: { generation, bindingRevision: "3", servingId: expectedServingId,
        app, variables, selected: { ...selected, generation }, live: { ...live, generation }, fence: claimed ? fence : null,
        manifests: { [deploymentId]: manifest, [expectedServingId]: manifest } } };
      if (name === "runtime_entry") return { data: runtime };
      if (name === "read_app_environment_resources") return { data: { app, environmentId: appEnvironmentId, generation, initial: true,
        code, currentDeploymentId: expectedServingId, bindings: [["function_address", functionName], ["function", "fixture"], ["trigger", "http"]]
        .map(([purpose, external_id]) => ({ purpose, external_id, account_id: "123", region, is_exclusive: true, subpath: "", generation: "1",
          resource_locator: purpose + ":" + external_id, infra_profile: null, evidence: { functionName, version: triggerQualifier, stableVersionId: "43" } })) } };
      if (name === "fc_alias_dispatch") return { data: { operationId: fence.operationId, dispatched: true, markerDigest: a.p_digest, rejected: false } };
      if (name === "fc_switch") return { data: a.p_step === "finish" ? { operationId: fence.operationId, generation, from: "43", to: "42",
        servingDeploymentId: deploymentId, observedAt: new Date().toISOString() } : { phase: a.p_step } };
      throw Error(name);
    },
  };
  async function record(attemptId: string, versionId: string) {
    const evidence = await createFcEvidenceReader({ admin, env: process.env, readVersion,
      readAttempt: async () => ({ target, attemptId, versionId, artifactDigest: digest, configRef: null, checksum: "123", database: null, desired }),
    }).captureEvidence(target, attemptId);
    return { target, targetDeploymentId: attemptId, versionId, artifactDigest: digest, source: "deploy", servingVersionId: "43",
      servingDeploymentId: expectedServingId, evidence, status: versionId === "42" ? "retained" : "serving",
      entry: { target, versionId, ...policy, triggerId: "http", endpoint, policyDigest: trigger.policyDigest, minInstances: 0, checksum: "123" } };
  }
  const selected = await record(deploymentId, "42"), live = await record(expectedServingId, "43");
  const request = server(makeAppsRepo({ getCurrentUser: async () => ({ data: { user: { id: userId } } }),
    serviceRoleClient: async () => admin, forge: { hostsRepo: () => true } }));
  const input = await confirm(request);
  for (const change of [{ cpu: 2 }, { memorySize: 256 }, { role: "acs:ram::123:role/previous" },
    { internetAccess: false }, { vpcConfig: { ...vpcConfig, vpcId: "vpc-previous" } },
    { vpcConfig: { ...vpcConfig, securityGroupId: "sg-previous" } }, { layers: ["other-layer"] }]) {
    drift = change;
    const blocked = await (await request({}, "-preview")).json() as any;
    assert.equal(blocked.allowed, false, Object.keys(change)[0]);
    assert.deepEqual(blocked.reasonCodes, ["config_changed"]);
    assert.equal((await request(input)).status, 409);
    assert.equal(claimed, false);
    assert.equal(writes, 0);
  }
  // Different deploy markers and absent versus empty layers are equivalent.
  drift = {};
  triggerQualifier = "LATEST";
  assert.equal((await request(input)).status, 409);
  assert.equal(writes, 0);
  triggerQualifier = "stable";
  const savedCpu = config.cpu;
  config.cpu = 0;
  assert.equal((await request(input)).status, 409);
  assert.equal(writes, 0);
  config.cpu = savedCpu;
  variables[0].value = "red";
  assert.equal((await request(input)).status, 409);
  variables[0].value = "blue";
  secret.revoked_at = new Date().toISOString();
  assert.equal((await request(input)).status, 409);
  secret.revoked_at = null;
  assert.equal(writes, 0);
  const res = await request(input);
  assert.equal(res.status, 200);
  assert.ok(!(await res.text()).includes(token));
  assert.equal(writes, 1);
});

for (const mode of ["loseBegin", "reject", "drift"] as const) {
  test("rollback recovery for " + mode + " never issues a second write", async t => {
    enable(t);
    const { state, request } = fixture();
    const input = await confirm(request);
    state[mode] = true;
    state.reject = !state.loseBegin;
    state.loseTerminal = true;
    const initial = await request(input);
    assert.match(await initial.text(), /provider_outcome_unknown/);
    if (state.loseBegin) assert.match(await (await request(input)).text(), /provider_outcome_unknown/);
    for (let i = 0; i < 2; i++) {
      const res = await request(input);
      assert.equal(res.status, 409);
      assert.match(await res.text(), new RegExp(state.loseBegin ? "rollback_cancelled" : state.drift ? "provider_outcome_unknown" : "rollback_not_written"));
    }
    assert.equal(state.writes, state.loseBegin ? 0 : 1);
    assert.equal(state.failed, mode === "reject");
    assert.equal(state.cancelled, state.loseBegin);
  });
}
