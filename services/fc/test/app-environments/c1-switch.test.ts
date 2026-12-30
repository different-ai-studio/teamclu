import test from "node:test";
import assert from "node:assert/strict";
import { makeFcVersions } from "../../src/lib/app-platform/aliyun/versions.js";
import { createFcSwitch } from "../../src/lib/app-environments/fc-switch.js";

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
test("unclassified 4xx or inconsistent provider codes never prove non-delivery", async () => {
  for (const data of [undefined, { Code: "Other" }, { Code: "AccessDenied", code: "Timeout" }, { Code: "AccessDenied", statusCode: 408 }]) {
    const { state, run } = providerRace(false, Object.assign(Error("denied"), { name: "ClientError", statusCode: 403, code: "AccessDenied", data }));
    await assert.rejects(run());
    assert.deepEqual(state.proofs, ["prepare"]);
    assert.equal(state.commits, 0);
  }
});
