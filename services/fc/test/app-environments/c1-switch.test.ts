import test from "node:test";
import assert from "node:assert/strict";
import { makeFcVersions } from "../../src/lib/app-platform/aliyun/versions.js";
import { createFcSwitch, fcEnabled } from "../../src/lib/app-environments/fc-switch.js";

const fence = { operationId: "op", appId: "app", environmentId: "env", generation: "8", token: "token", attemptId: "d" };
const target = { appId: "app", environmentId: "env", functionId: "id", functionName: "fn", accountId: "123", region: "hz" };
const intent = { operationId: "op", from: "1", to: "2" };
const plan = { target, mode: "stable" as const, versionId: "2", minInstances: 0 as const, login: "none" as const,
  endpoint: "https://test", triggerId: "http", routingDigest: "a".repeat(64), checksum: "1",
  config: { runtime: "nodejs20", handler: "index.handler", memorySize: 512, cpu: 1, timeout: 60,
    diskSize: 512, internetAccess: true, environmentVariables: {
      TEAMCLU_APP_ID: "app", TEAMCLU_APP_ENVIRONMENT_ID: "env", TEAMCLU_DEPLOY_MARKER: "secret",
    } } };
function setup(provider?: ReturnType<typeof makeFcVersions>) {
  const state = { proofs: [] as string[], dispatched: 0, writes: 0, commits: 0, reserved: false, old: false, gray: false, dbDown: false };
  const service = () => createFcSwitch({
    aliasDispatch: async (_, step) => { state.proofs.push(step); },
    dispatched: async () => { state.dispatched++; },
    versions: provider ?? {
      readStable: async () => ({ primary: state.old || !state.writes ? "1" : "2", weighted: state.gray && state.writes ? ["3"] : [] }),
      switchStable: async (_target, _intent, checkpoint) => {
        await checkpoint?.("prepare", "a".repeat(64));
        state.writes++;
      },
      publish: async () => { throw Error("must not publish"); },
    },
    entry: {
      inspect: async () => ({ latest: 0, stable: 0, trigger: { endpoint: plan.endpoint, triggerId: "http",
        qualifier: "stable" as const, policyDigest: "b".repeat(64) } }),
      verify: async () => {}, attach: async () => { throw Error("unexpected attach"); }, scale: async () => {},
    },
    load: async () => plan,
    step: async (_f, step, input) => {
      assert.ok(!JSON.stringify(input).includes("secret"));
      if (step === "alias") {
        if (state.reserved) throw Error("busy");
        state.reserved = true;
      }
      if (step === "finish") {
        if (state.dbDown) throw Error("db");
        state.commits++;
        return { operationId: "op", generation: "8", from: "1", to: "2", observedAt: new Date().toISOString(), servingDeploymentId: "d" };
      }
      return {};
    },
  });
  return { state, run: () => service().switchAndCommit(fence, intent, target) };
}
for (const bad of ["old","gray"] as const) test("no live commit after " + bad + " readback", async () => {
  const { state, run } = setup();
  state[bad] = true;
  await assert.rejects(run());
  assert.equal(state.commits, 0);
  assert.equal(state.writes, 1);
});
test("lost commit and restart cannot repeat alias mutation", async () => {
  const { state, run } = setup();
  state.dbDown = true;
  await assert.rejects(run(), /db/);
  await assert.rejects(run());
  assert.equal(state.writes, 1);
  assert.equal(state.commits, 0);
});
function providerRace(driftBeforeDispatch: boolean, failure = Error("timeout"), discardMarker = false) {
  let reads = 0, writes = 0, marker = "";
  const provider = makeFcVersions({
    getFunctionWithOptions: async () => ({ body: { functionId: "id", functionName: "fn" } }),
    listFunctionVersionsWithOptions: async () => ({ body: { versions: [{ versionId: "2" }] } }),
    listAliasesWithOptions: async () => ({ body: { aliases: [{ aliasName: "stable", description: marker,
      versionId: (++reads > 1 && driftBeforeDispatch) || writes ? "2" : "1" }] } }),
    updateAliasWithOptions: async (_n: string, _a: string, req: any) => {
      writes++;
      marker = discardMarker ? "teamclu:op" : req.body.description;
      throw failure;
    },
  } as any, target);
  return { ...setup(provider), writes: () => writes };
}
test("pre-dispatch alias drift to the target cannot commit even on replay", async () => {
  const { state, run, writes } = providerRace(true);
  await assert.rejects(run(), /fc_version_unverified/);
  await assert.rejects(run());
  assert.equal(writes(), 0);
  assert.deepEqual(state.proofs, []);
  assert.equal(state.dispatched, 0);
  assert.equal(state.commits, 0);
});
test("an explicit SDK rejection must not be reconciled as a lost response", async () => {
  const { state, run } = providerRace(false, Object.assign(Error("AccessDenied"), { name: "ClientError", statusCode: 403, code: "AccessDenied", data: { Code: "AccessDenied" } }));
  await assert.rejects(run());
  assert.equal(state.commits, 0);
  assert.equal(state.dispatched, 0);
  assert.deepEqual(state.proofs, ["prepare", "rejected"]);
});
test("an ambiguous alias write cannot commit a concurrent unmarked update", async () => {
  const { state, run, writes } = providerRace(false, Error("timeout"), true);
  await assert.rejects(run());
  assert.equal(state.commits, 0);
  assert.equal(writes(), 1);
});
test("lost write response with independent exact stable, no traffic or SLS", async () => {
  const { state, run, writes } = providerRace(false);
  assert.equal((await run()).to, "2");
  assert.equal(state.commits, 1);
  assert.equal(writes(), 1);
  assert.equal(state.dispatched, 1);
});
test("pilot needs both a per-kind flag and the exact allowlisted pair", () => {
  const env = { APPS_FC_DEPLOY_ENABLED: "true", APPS_FC_ENVIRONMENTS: "app/env" };
  assert.equal(fcEnabled(fence, "deploy", {}), false);
  assert.equal(fcEnabled(fence, "deploy", env), true);
  assert.equal(fcEnabled(fence, "adopt", env), false);
  assert.equal(fcEnabled({ ...fence, environmentId: "sibling" }, "deploy", env), false);
});

test("admission checks the expected app and source before obtaining a sticky owner", async () => {
  const { adoptFcEntry } = await import("../../src/lib/app-environments/fc-switch.js");
  let reads = 0;
  const service = {
    admin: { rpc: async () => { reads++; return { data: null, error: null }; } },
    userId: "user",
    expected: async () => { throw Error("untrusted"); },
  };
  await assert.rejects(adoptFcEntry(service, target, "key", {}));
  assert.equal(reads, 0);
});

test("internal adoption service verifies the serving deployment before acquiring a non-expiring owner", async t => {
  const { adoptFcEntry } = await import("../../src/lib/app-environments/fc-switch.js");
  const { setAppPlatformForTests } = await import("../../src/lib/app-platform/index.js");
  const { createFakeAppPlatform } = await import("../fixtures/app-platform/fake.js");
  const { ORIGIN_ENV } = await import("../fixtures/apps-origin-auth/config.js");
  const { randomUUID } = await import("node:crypto");
  const appId = randomUUID(), environmentId = randomUUID(), deploymentId = randomUUID(), operationId = randomUUID();
  const region = "cn-hangzhou", code = "e-k7m2q9vx4n8p", triggerId = "trigger";
  const endpoint = "https://hello.cn-hangzhou-vpc.fcapp.run";
  const env = { ...ORIGIN_ENV, APPS_FC_ADOPT_ENABLED: "true", APPS_FC_ENVIRONMENTS: appId + "/" + environmentId,
    APPS_FC_ORIGIN_MODE: "private-trigger-jwt", APPS_PUBLIC_DOMAIN: "apps.test", ALIYUN_ACCOUNT_ID: "123",
    APPS_REGION: region, APPS_OSS_BUCKET: "stage", TEAMCLU_APP_ENVIRONMENT_PILOT_IDS: appId };
  const calls: string[] = [];
  const app = { id: appId, org_id: randomUUID(), slug: "demo", app_code: "a-k7m2q9vx4n8p", infra_profile: null,
    function_naming_mode: "environment_code", fc_function_name: code, fc_region: region, oss_bucket: null };
  const bindings = [["trigger",triggerId],["function_address",code],["function","fn"]].map(([purpose, external_id]) => ({
    purpose, external_id, resource_locator: purpose + ":" + external_id, is_exclusive: true, generation: "1",
    account_id: "123", region, infra_profile: null, subpath: "", evidence: {functionName:code},
  }));
  let stable = false, attached = false, locked = false;
  const { platform } = createFakeAppPlatform({ region });
  const original = platform.compute.ops;
  platform.compute.ops = opts => ({ ...original(opts), stableEntry: () => ({
    inspect: async () => ({latest: 0, stable: null, trigger: {
      triggerId, endpoint, qualifier: attached ? "stable" : "LATEST", policyDigest: "a".repeat(64) }}),
    verify: async () => {}, scale: async () => assert.fail(), attach: async () => { attached = true; },
  }) });
  platform.compute.fcVersions = () => ({
    publish: async target => { calls.push("write-version"); return {target,versionId:"9"}; },
    readStable: async () => stable ? {primary:"9",weighted:[]} : null, switchStable: async () => { stable = true; },
    remove: async () => assert.fail(), references: async () => new Set(), readVersion: async () => assert.fail(),
  });
  setAppPlatformForTests(() => ({platform}));
  t.after(() => setAppPlatformForTests(null));
  const service = {
    userId: "user",
    admin: { rpc: async (name: string, args: any) => {
      if (name === "environment_operation") return { data: {revision:"revision", projection: {
        environment_code: code, fc_endpoint: endpoint, runtime:"node", deployed_type:"static_web", fc_status:"live" }}, error:null };
      if (name === "runtime_entry") return { data: { ...app, app_environment_id: environmentId, initial_environment_id: appId,
        fc_endpoint: endpoint, auth_mode:"none", multi:true, session_version:"1" }, error:null };
      if (name === "read_app_environment_resources") return {data: { app, code, environmentId, initial:false, bindings,
        generation:locked ? "2" : "1",currentDeploymentId:deploymentId }, error:null};
      if (name === "begin_fc_adoption") {
        assert.equal(args.p_binding_revision, "1");
        calls.push("lock");
        locked = true;
        return { data: {appId,environmentId,operationId,attemptId:null,token:null,generation:"2"}, error:null };
      }
      if (name === "fc_switch") {
        calls.push(args.p_step);
        return {data: {operationId,generation:"2",from:null,to:"9",servingDeploymentId:deploymentId,
          observedAt:new Date().toISOString()},error:null};
      }
      assert.fail(name);
    }},
    expected: async () => ({ deploymentId, repositoryId:"gitea:test:1", checksum:"123", triggerId, endpoint,
      generation:"1", bindingRevision:"1", releaseId:randomUUID(),
      target:{appId, environmentId, accountId:"123", region, functionName:code, functionId:"fn"}, config: { ...plan.config,
      environmentVariables:{ TEAMCLU_APP_ID:appId, TEAMCLU_APP_ENVIRONMENT_ID:environmentId,TEAMCLU_DEPLOY_MARKER:"secret" } } }),
  };
  const receipt = await adoptFcEntry(service, {appId,environmentId}, "key", env);
  assert.equal(receipt.servingDeploymentId, deploymentId);
  assert.deepEqual(calls, ["lock","publish","write-version","alias","update","verified","finish"]);
});

test("unclassified 4xx or inconsistent provider codes never prove non-delivery", async () => {
  for (const data of [undefined, { Code: "Other" }, { Code: "AccessDenied", code: "Timeout" }, { Code: "AccessDenied", statusCode: 408 }]) {
    const { state, run } = providerRace(false, Object.assign(Error("denied"), { name: "ClientError", statusCode: 403, code: "AccessDenied", data }));
    await assert.rejects(run());
    assert.deepEqual(state.proofs, ["prepare"]);
    assert.equal(state.commits, 0);
  }
});
