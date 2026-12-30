import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { aliasCheckpoints, createFcSwitch } from "../../src/lib/app-environments/fc-switch.js";
import { makeFcVersions } from "../../src/lib/app-platform/aliyun/versions.js";
import { createFcReconciler } from "../../src/lib/app-environments/fc-reconcile.js";
import { reclaimStaleDeploy } from "../../src/lib/provisioning/app-deploy-reclaim.js";

const fence = { appId: "app", environmentId: "env", operationId: "op", attemptId: "attempt", token: "token", generation: "9" };
const target = { appId: "app", environmentId: "env", functionId: "id", functionName: "fn", accountId: "123", region: "hz" };
const requestHash = "b".repeat(64);
const entry = { mode: "stable", target, versionId: "42", triggerId: "http", endpoint: "https://test",
  policyDigest: "a".repeat(64), minInstances: 0, login: "none", checksum: "123", routingDigest: "c".repeat(64) };
function setup(revokeOnCheck = false, returnFromSdk = false) {
  const intent = { operationId: "op", generation: "9", kind: "deploy", phase: "alias", from: "41", to: "42",
    targetDeploymentId: "attempt", versionOperationId: "op", dispatched: true, markerDigest: null as string | null, rejected: false, entry };
  const state = { allowed: true, id: "id", alias: "42", marker: "op", weighted: false, duplicate: false,
    trigger: "http", checks: 0, attempts: 0, committed: false, evidence: true };
  const versions = makeFcVersions({
    updateAliasWithOptions: async (_name: string, _alias: string, request: any) => {
      state.alias = request.body.versionId;
      state.marker = request.body.description.slice("teamclu:".length);
      // Model a write that took effect, but whose caller never persisted ACK.
      if (!returnFromSdk) throw Error("process exit");
    },
    getFunctionWithOptions: async () => ({ body: { functionId: state.id, functionName: "fn" } }),
    listFunctionVersionsWithOptions: async () => ({ body: { versions: [
      { versionId: "42", description: "teamclu:op" },
      { versionId: "43", description: state.duplicate ? "teamclu:op" : "teamclu:other" },
    ] } }),
    listAliasesWithOptions: async () => ({ body: { aliases: [{ aliasName: "stable", versionId: state.alias,
      additionalVersionWeight: state.weighted ? { "41": 0.02 } : {}, description: "teamclu:" + state.marker }] } }),
  } as any, target);
  const run = createFcReconciler({
    requestHash, versions,
    entry: { inspect: async () => ({ stable: 0, latest: 0, trigger: { qualifier: "stable" as const,
      triggerId: state.trigger, endpoint: entry.endpoint, policyDigest: entry.policyDigest } }) },
    authorize: async () => state.allowed,
    verify: async () => { state.checks++; if (revokeOnCheck) state.allowed = false; if (!state.evidence) throw Error("changed"); return {}; },
    ops: {
      fcReconcile: async () => ({ ...intent }),
      fcSwitch: async (_f, step) => {
        if (step === "verified" && intent.phase === "alias") { intent.phase = step; return { phase: step }; }
        if (step !== "finish" || intent.phase !== "verified") throw Error("race");
        state.attempts++;
        if (!state.allowed || state.committed) throw Error("stale");
        state.committed = true;
        return { operationId: "op", generation: "9", from: "41", to: "42", servingDeploymentId: "attempt",
          observedAt: new Date().toISOString() };
      },
    },
  }).reconcileFcOperation;
  return { run: () => run(fence), state, intent, versions };
}
for (const phase of ["claimed", "latest", "publish", "bound", "candidate", "create", "update", "scale"])
  test("interruption at " + phase + " cannot dispatch or finish", async () => {
    const { run, intent, state } = setup();
    intent.phase = phase;
    assert.equal(await run(), "unknown");
    assert.equal(state.attempts, 0);
  });
for (const drift of [{ allowed: false }, { alias: "41" }, { marker: "other" }, { duplicate: true },
  { weighted: true }, { id: "rebuilt" }, { trigger: "other" }, { evidence: false }])
  test("retain fence on " + JSON.stringify(drift), async () => {
    const { run, state } = setup();
    Object.assign(state, drift);
    assert.equal(await run(), "unknown");
    assert.equal(state.attempts, 0);
  });
test("reservation without dispatch is never proof, even if target is observed", async () => {
  const { run, state, intent } = setup();
  intent.dispatched = false;
  assert.equal(await run(), "unknown");
  assert.equal(state.attempts, 0);
});
test("an old alias can converge later, one recovery transaction wins", async () => {
  const { run, state } = setup();
  state.alias = "41";
  assert.equal(await run(), "unknown");
  state.alias = "42";
  assert.ok((await Promise.all([run(), run()])).includes("committed"));
  assert.ok(state.committed);
});
test("verified but lost DB result recovers without any provider writer", async () => {
  const { run, intent } = setup();
  intent.phase = "verified";
  assert.equal(await run(), "committed");
});
test("only an already recorded rejection yields failed", async () => {
  const { run, intent, state } = setup();
  intent.phase = "failed";
  assert.equal(await run(), "failed");
  assert.equal(state.attempts, 0);
});
test("legacy stale reclamation never abandons an environment owner without a legacy row", async () => {
  const never = async (): Promise<never> => { throw Error("not legacy"); };
  assert.equal(await reclaimStaleDeploy({ pendingOperation: never, releaseOperation: never, abandonApp: never },
    "app", { fcStatus: "deploying", deployStartedAt: new Date(1), deployToken: "token", environmentId: "env" }), "blocked");
});

test("operator recovery requires independent permission and records only scoped IDs", async () => {
  const { recoverFcOperation } = await import("../../src/lib/app-environments/fc-reconcile.js");
  const events: object[] = [];
  let allowed = false, reads = 0;
  const service = {
    operatorId: "operator",
    authorizeOperator: async () => allowed,
    audit: async (event: object) => { events.push(event); },
    authorize: async () => true, requestHash, versions: {},
    entry: { inspect: async () => assert.fail() }, verify: async () => assert.fail(),
    ops: {
      fcSwitch: async () => assert.fail(),
      fcReconcile: async () => { reads++; return { generation: "9", operationId: "op", phase: "failed" }; },
    },
  };
  assert.equal(await recoverFcOperation(service, fence), "unknown");
  assert.equal(reads, 0);
  allowed = true;
  assert.equal(await recoverFcOperation(service, fence), "failed");
  assert.equal(reads, 1);
  assert.equal(events.length, 2);
  assert.ok(!JSON.stringify(events).includes("token"));
});

test("permission lost between readback and repair leaves the original operation pending", async () => {
  const { run, intent, state } = setup(true);
  assert.equal(await run(), "unknown");
  assert.equal(state.checks, 1);
  assert.equal(state.attempts, 0);
  assert.equal(intent.phase, "alias");
});

test("an actual update lost before SDK return can only recover with its exact private marker", async () => {
  const { run, state, intent, versions } = setup();
  intent.dispatched = false;
  state.alias = "41";
  await assert.rejects(versions.switchStable(target, { operationId: "op", from: "41", to: "42" },
    async (step, digest) => {
      assert.equal(step, "prepare");
      assert.equal(state.alias, "41");
      intent.markerDigest = digest;
    }));
  assert.match(state.marker, /^op:[0-9a-f]{32}$/);
  assert.equal(intent.markerDigest, createHash("sha256").update("teamclu:" + state.marker).digest("hex"));
  const original = state.marker;
  for (const marker of ["op", "op:" + "0".repeat(32), "other:" + original.slice(3)]) {
    state.marker = marker;
    assert.equal(await run(), "unknown");
  }
  state.marker = original;
  intent.rejected = true;
  assert.equal(await run(), "unknown");
  intent.rejected = false;
  assert.equal(await run(), "committed");
  assert.equal(state.attempts, 1);
});

test("losing the acknowledgement transaction after SDK success only replays the commit", async () => {
  const { run, state, intent, versions } = setup(false, true);
  intent.dispatched = false;
  state.alias = intent.from;
  const steps: string[] = [];
  const service = createFcSwitch({
    versions,
    ...aliasCheckpoints({ fcReconcile: async (_f, step, hash, digest) => {
      steps.push(step);
      assert.equal(hash, requestHash);
      if (step === "dispatched") throw Error("lost ack");
      intent.markerDigest = digest!;
      return intent;
    } }, requestHash),
    step: async (_f, step) => { steps.push(step); },
    load: async () => ({ ...entry, mode: "stable" as const, minInstances: 0 as const,
      login: "none" as const, config: {} }),
    entry: {
      inspect: async () => ({ latest: 0, stable: 0, trigger: { endpoint: entry.endpoint,
        triggerId: entry.triggerId, qualifier: "stable" as const, policyDigest: entry.policyDigest } }),
      verify: async () => {}, scale: async () => assert.fail(), attach: async () => assert.fail(),
    },
  });
  await assert.rejects(service.switchAndCommit(fence, intent, target), /lost ack/);
  assert.deepEqual(steps, ["alias", "prepare", "dispatched"]);
  assert.equal(await run(), "committed");
  assert.equal(state.attempts, 1);
});
