import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { promotionDeadline, promotionRecovery } from "../../src/lib/app-environments/request-execution.js";

function fixture() {
  const binding = {
    teamId: randomUUID(), appId: randomUUID(), environmentId: randomUUID(),
    requestId: randomUUID(), executionId: randomUUID(), userId: randomUUID(),
    agentId: randomUUID(), sessionId: randomUUID(), deviceId: randomUUID(),
    hostGenerationId: randomUUID(), generation: "7", attempt: 2, digest: "a".repeat(64),
  };
  return {
    assignment: binding, runtime: { ...binding },
    now: 100, sessionExpiresAt: 200, executionExpiresAt: 300, approvalExpiresAt: 150,
    authority: "approver", access: "prompt", reachable: true, active: true,
    allowedActions: ["context", "merge", "deploy"], action: "context",
  } as const;
}

test("shared prompt agent can read pinned context only within all trusted deadlines", async () => {
  const f = fixture();
  assert.equal(await promotionDeadline(async () => f), 150);
  assert.equal(await promotionDeadline(async () => ({
    ...f, authority: "publisher", approvalExpiresAt: null, access: "owner",
  })), 200);
  assert.equal(await promotionDeadline(async () => null), null);
  assert.equal(await promotionDeadline(async () => { throw Error("offline"); }), null);
});

test("session substitution on the same host, revoked sharing and stale attempts fail closed", async () => {
  const f = fixture();
  for (const key of Object.keys(f.runtime)) {
    assert.equal(await promotionDeadline(async () => ({
      ...f, runtime: { ...f.runtime, [key]: randomUUID() },
    })), null, key);
  }
  for (const patch of [
    { active: false }, { reachable: false }, { access: "view" }, { access: null },
    { authority: null }, { sessionExpiresAt: null }, { sessionExpiresAt: Infinity },
    { approvalExpiresAt: null }, { now: 150 }, { executionExpiresAt: 100 },
    { action: "verify" }, { action: "push", allowedActions: ["push"] },
  ] as const) {
    assert.equal(await promotionDeadline(async () => ({ ...f, ...patch })), null);
  }
});

test("SQL committed before FC rejection needs human retry, never repeats completed work", async () => {
  const receipts = {
    fc: "failed", merge: "committed", migration: "committed",
    revoked: true, drained: true, baseline: "attributed",
  } as const;
  assert.deepEqual(await promotionRecovery(async () => receipts), {
    state: "await_user", skipMerge: true, skipMigration: true,
  });
  for (const patch of [
    { fc: "unknown" }, { migration: "unknown" }, { drained: false },
    { revoked: false }, { baseline: "unknown" },
  ] as const) {
    assert.deepEqual(await promotionRecovery(async () => ({ ...receipts, ...patch })), { state: "hold" });
  }
  assert.deepEqual(await promotionRecovery(async () => ({ ...receipts, baseline: "drift" })),
    { state: "review" });
  assert.deepEqual(await promotionRecovery(async () => ({ ...receipts, fc: "committed" })),
    { state: "record_commit" });
  assert.deepEqual(await promotionRecovery(async () => { throw Error("alias unavailable"); }),
    { state: "hold" });
});

test("matching malformed bindings cannot stand in for proof", async () => {
  const f = fixture();
  for (const patch of [
    { sessionId: "" }, { hostGenerationId: " " }, { deviceId: "" },
    { generation: "0" }, { attempt: 0 }, { digest: "wrong" },
  ]) {
    const binding = { ...f.assignment, ...patch };
    assert.equal(await promotionDeadline(async () => ({
      ...f, assignment: binding, runtime: binding,
    })), null);
  }
});
