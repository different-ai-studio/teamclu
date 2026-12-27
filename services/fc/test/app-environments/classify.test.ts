import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, type Snapshot } from "../../src/lib/app-environments/classify.js";

const previousId = "10000000-0000-4000-8000-000000000001";
const failedId = "10000000-0000-4000-8000-000000000002";
const sha = "a".repeat(40);
const head = "b".repeat(40);
const config = { auth: "none", variablesRevision: "v1" } as const;
const idle: Snapshot = {
  deployment: "prod", orgId: "20000000-0000-4000-8000-000000000001",
  appId: "9ff76c50-0000-4000-8000-000000000001", sourceRevision: "r1",
  profile: null, status: null, provision: "ready", resources: [],
  historical: null, runtime: { state: "absent" }, latestAttempt: null,
  repository: { state: "verified", defaultBranch: "master", heads: { master: head } },
  current: config, operations: [], conflicts: [], grants: [],
};
const live: Snapshot = {
  ...idle, status: "live", runtime: { state: "serving", id: previousId },
  historical: { id: previousId, revision: { kind: "git", value: sha }, config, recovery: "verified" },
  latestAttempt: { id: previousId, result: "success" },
};
const updateFailed: Snapshot = {
  ...live, status: "deploy_error", latestAttempt: { id: failedId, result: "failed" },
};

test("a1_classify G1 keeps deployed SHA and config separate from HEAD and current policy", () => {
  const snapshot: Snapshot = { ...live, current: { auth: "platform", variablesRevision: "v2" } };
  const before = structuredClone(snapshot);
  assert.deepEqual(classify(snapshot), {
    group: "G1", disposition: "ready", servingId: previousId, attemptId: previousId,
    branch: "master", warnings: ["auth_changed", "variables_changed"],
  });
  assert.deepEqual(snapshot, before);
});

test("a1_classify G2 digest alone permits registration but prevents first replacement", () => {
  const digest = "c".repeat(64);
  const snapshot: Snapshot = {
    ...live, repository: { state: "unreadable" },
    historical: { ...live.historical!, revision: { kind: "sha256", value: digest }, recovery: "missing" },
  };
  assert.deepEqual(classify(snapshot), {
    group: "G2", disposition: "ready", servingId: previousId, attemptId: previousId,
    branch: null, warnings: ["branch_unverified", "not_rebuildable", "replacement_blocked"],
  });
  assert.equal(snapshot.historical!.revision!.value, digest);
});

test("a1_classify G3 9ff76c50 requires actual service evidence for the previous deployment", () => {
  const result = classify(updateFailed);
  assert.equal(result.group, "G3");
  assert.equal(result.disposition, "ready");
  assert.equal(result.servingId, previousId);
  assert.equal(result.attemptId, failedId);
  assert.ok(result.warnings.includes("update_failed"));
  const unresolved = classify({ ...updateFailed, runtime: { state: "unknown" } });
  assert.equal(unresolved.disposition, "wait");
  assert.equal(unresolved.servingId, null);
  assert.equal(classify({ ...updateFailed, runtime: { state: "serving", id: failedId } }).disposition, "block");
});

test("a1_classify first failure with or without allocated function never serves", () => {
  const residual = [{ kind: "function", id: "fc/legacy" }] as const;
  for (const resources of [[], residual]) {
    const firstFailed: Snapshot = {
      ...idle, status: "deploy_error", latestAttempt: updateFailed.latestAttempt, resources,
    };
    const result = classify(firstFailed);
    assert.equal(result.group, "first_failed");
    assert.equal(result.servingId, null);
    assert.equal(result.attemptId, failedId);
    assert.equal(result.disposition, "ready");
  }
});

test("a1_classify G4–G6 preserve offline history, NOLOGIN without reader, and residual resources", () => {
  const roles = [{ kind: "role", id: "db/owner", login: false }] as const;
  const resources = [...roles, { kind: "schema", id: "db/schema" }] as const;
  const offline: Snapshot = { ...live, status: "uninstalled", runtime: idle.runtime, resources };
  for (const [snapshot, group] of [
    [offline, "G4"], [{ ...idle, resources }, "G5"], [{ ...idle, resources: roles }, "G6"], [idle, "G6"],
  ] as const) {
    const before = structuredClone(snapshot);
    const result = classify(snapshot);
    assert.equal(result.group, group);
    assert.equal(result.servingId, null);
    assert.equal(result.disposition, "ready");
    assert.deepEqual(snapshot, before);
  }
  assert.equal(classify({ ...offline, runtime: live.runtime }).disposition, "block");
});

test("a1_classify G7 preserves failed initialization and only binds verified branches", () => {
  for (const state of ["local", "empty", "unreadable"] as const) {
    const result = classify({ ...idle, provision: "error", repository: { state } });
    assert.equal(result.group, "G7");
    assert.equal(result.disposition, "ready");
    assert.ok(result.warnings.includes("initialization_incomplete"));
    assert.equal(result.branch, null);
  }
  const repository = { state: "verified", defaultBranch: "stable", heads: { stable: head } } as const;
  assert.equal(classify({ ...idle, provision: "repo_created", repository }).branch, "stable");
  assert.equal(classify({ ...idle, repository: { ...repository, heads: { stable: head, main: sha } } }).branch, "main");
  assert.equal(classify({ ...idle, repository: { ...repository, heads: {} } }).branch, null);
});

test("a1_classify conflicts override pending operations and preserved exceptions", () => {
  const copyPending: Snapshot = { ...updateFailed, operations: ["copy"] };
  assert.equal(classify(copyPending).disposition, "wait");
  for (const conflict of ["ownership", "profile", "auth", "authorization", "runtime"] as const) {
    assert.equal(classify({ ...copyPending, conflicts: [conflict] }).disposition, "block");
  }
  for (const operation of ["deploy", "uninstall", "delete", "lease", "callback", "publish", "revision_changed", "initialize", "unknown"] as const) {
    assert.equal(classify({ ...idle, operations: [operation] }).disposition, "wait");
  }
  const grant = { gatewayId: "30000000-0000-4000-8000-000000000001", mappingsReady: false, intended: [], actual: [] };
  assert.equal(classify({ ...idle, grants: [grant] }).disposition, "wait");
});

test("a1_classify inconsistent deployment history cannot be staged", () => {
  assert.equal(classify({ ...live, latestAttempt: updateFailed.latestAttempt }).disposition, "block");
  assert.equal(classify({ ...updateFailed, latestAttempt: null }).disposition, "block");
  assert.equal(classify({ ...live, latestAttempt: { id: failedId, result: "success" } }).disposition, "block");
  assert.equal(classify({ ...live, historical: null, runtime: { state: "unknown" } }).disposition, "block");
});

test("a1_classify retained instance permits recovery without claiming rebuildability", () => {
  const historical = { ...live.historical!, recovery: "retained_instance" as const, revision: null };
  const result = classify({ ...live, historical });
  assert.equal(result.servingId, previousId);
  assert.deepEqual(result.warnings, ["missing_revision", "not_rebuildable"]);
});

test("a1_classify blocks truncated app or organization IDs and blank evidence identities", () => {
  for (const patch of [
    { appId: "9ff76c50" },
    { orgId: "20000000" },
    { appId: "9ff76c50-0000-4000-8000-00000000000z" },
    { orgId: "20000000-0000-4000-8000-00000000000z" },
    { sourceRevision: "  \t" },
    { latestAttempt: { ...updateFailed.latestAttempt!, id: "" } },
    { latestAttempt: { ...updateFailed.latestAttempt!, id: "  " } },
    { historical: { ...live.historical!, id: " " }, runtime: { state: "serving", id: " " } },
  ] as const) {
    const result = classify({ ...updateFailed, ...patch });
    assert.equal(result.disposition, "block");
    assert.ok(result.warnings.includes("invalid_identity_or_status"));
  }
});
