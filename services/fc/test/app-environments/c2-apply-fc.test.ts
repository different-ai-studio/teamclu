import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { makeAppsRepo } from "../../src/lib/app-platform/service/apps.js";
import { promotionApply, type PromotionApplyInput } from "../../src/lib/app-environments/request-apply.js";

test("promotion uses fenced target reservations and refuses to write FC when target secrets are unavailable", async t => {
  const env = { AUTH_BASE_URL: "https://api.example.org", ALIYUN_ACCOUNT_ID: "123", APPS_REGION: "cn-hangzhou", APPS_OSS_BUCKET: "archive",
    APPS_PUBLIC_DOMAIN: "apps.example.org", APPS_FC_ORIGIN_MODE: "private-trigger-jwt", APPS_CLOUD_API_URL: "" };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  const appId = randomUUID(), environmentId = randomUUID(), attemptId = randomUUID();
  const code = "e-k7m2q9vx4n8p";
  const fence = { appId, environmentId, attemptId, generation: "1", operationId: randomUUID(), token: "secret" };
  const projection = { id: appId, slug: "managed", app_code: "a-k7m2q9vx4n8p", org_id: randomUUID(),
    function_naming_mode: "environment_code", infra_profile: null, fc_function_name: code, fc_region: null,
    oss_bucket: null, type: "static_web", runtime: "node", auth_mode: "none", uses_app_code_domain: true };
  const source = { appId, appEnvironmentId: randomUUID(), commitSha: "a".repeat(40), repositoryId: "gitea:host:1" };
  const ossObjectName = "app-releases/" + appId + "/" + randomUUID() + "/" + "f".repeat(64) + "/code.zip";
  const archiveEvidence = { locator: "oss://archive/" + ossObjectName };
  const events: string[] = [];
  let legacy = false;
  const admin = {
    async rpc(name: string, args: any) {
      events.push(name);
      if (name === "read_environment_deploy_target") {
        assert.deepEqual(args.p_fence, fence);
        const binding = { account_id: "123", region: env.APPS_REGION, infra_profile: null, generation: 1, subpath: "" };
        return { data: { app: projection, environmentId, code, initial: false, generation: 1,
          currentDeploymentId: legacy ? randomUUID() : null, bindings: legacy ? [
            { ...binding, purpose: "function_address", external_id: code, resource_locator: "function_address:" + code, is_exclusive: true },
            { ...binding, purpose: "function", external_id: "fn1", resource_locator: "function:fn1", evidence: { functionName: code } },
          ] : [] } };
      }
      assert.equal(args.p_op, fence.operationId);
      if (name === "reserve_environment_storage") assert.equal(args.p_pin.prefix, "env-deployments/" + environmentId + "/");
      return { data: true };
    },
    from(table: string) {
      assert.equal(table, "app_secret_mode");
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { enabled: false } }) }) }) };
    },
  };
  const ops = {
    async readFcMode() { events.push("legacy"); return "legacy"; },
    async claimFc(owner: unknown, claim: any) {
      events.push("claim");
      assert.deepEqual(owner, fence);
      assert.equal(claim.target.environmentId, environmentId);
      assert.equal(claim.revision, source.commitSha);
      assert.deepEqual(claim.artifact, archiveEvidence);
      return { fcCandidate: { from: null } };
    },
    async fcSwitch(owner: unknown, step: string) { assert.deepEqual(owner, fence); events.push(step); },
  };
  const repo = makeAppsRepo({ validateAppOrigin() {}, appStorage: { async verifyBucket() {} },
    serviceRoleClient: () => assert.fail("must use supplied admin"), finalizeDeploy: () => assert.fail("must not write") });
  const input = { admin, ops, fence, projection, release: { manifest: { source }, archiveEvidence,
    ossBucketName: "archive", ossObjectName }, requestHash: "e".repeat(64), migrations: [],
    declaration: { build: { kind: "node", output: "artifact" }, start: { fcRuntime: "custom.debian10",
      command: ["/var/fc/lang/nodejs20/bin/node"], args: ["main.js"], layers: [], port: 9000 } } } as unknown as PromotionApplyInput;
  await assert.rejects(repo[promotionApply](input), { code: "app_environment_unavailable" });
  assert.deepEqual(events, ["assert_environment_fence", "read_environment_deploy_target",
    "reserve_environment_function", "reserve_environment_storage", "claim", "assert_environment_fence", "not_written"]);
  events.length = 0;
  await assert.rejects(repo[promotionApply]({ ...input, fence: { ...fence, environmentId: source.appEnvironmentId } }),
    { code: "app_environment_unavailable" });
  assert.deepEqual(events, []);
  legacy = true;
  await assert.rejects(repo[promotionApply](input), { code: "app_environment_unavailable" });
  assert.deepEqual(events, ["assert_environment_fence", "read_environment_deploy_target", "legacy"]);
});
