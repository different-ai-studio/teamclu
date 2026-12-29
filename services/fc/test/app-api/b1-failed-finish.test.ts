import assert from "node:assert/strict";
import { test } from "node:test";
import { environmentCommit } from "../../src/lib/app-environments/fence.js";
import { environmentOperations } from "../../src/lib/app-environments/operations.js";

const fence = {
  appId: "app", environmentId: "test", operationId: "operation", generation: "9007199254740993",
  attemptId: "attempt-1", token: "deploy-token",
};
const revision = "a".repeat(40);
const requestHash = "b".repeat(64);
const binding = { name: "fn", id: "fc-id", region: "region", account: "account", profile: null, triggerId: "trigger" };

function fixture() {
  const calls: unknown[] = [];
  const db = {
    async rpc(name: string, args: Record<string, unknown>) {
      // PostgREST receives JSON. Undefined deployment and gateway keys must disappear.
      calls.push({ name, args: JSON.parse(JSON.stringify(args)) });
      return { data: {}, error: null };
    },
  };
  const ops = environmentOperations(db, "user", { appId: "app", environmentId: "test", mode: "active" });
  return { db, ops, calls };
}

test("B2 failed finish sends only the operation fence, duplicate attempt, revision, request hash and status", async () => {
  const { db, ops, calls } = fixture();
  const commit = environmentCommit(fence, "deploy-token", "attempt-1", revision, requestHash, ops);
  commit.bindFunction(binding);
  await commit.finish(db);
  assert.deepEqual(calls, [{
    name: "environment_operation",
    args: {
      p_user: "user", p_app: "app", p_environment: "test", p_action: "finish",
      p_input: {
        appId: "app", environmentId: "test", operationId: "operation", generation: "9007199254740993",
        token: "deploy-token", attemptId: "attempt-1", attempt: "attempt-1", revision, requestHash, status: "failed",
      },
    },
  }]);
});

test("B2 successful finish carries deployment and binding outside the failed finish contract", async () => {
  const { db, ops, calls } = fixture();
  const commit = environmentCommit(fence, "deploy-token", "attempt-1", revision, requestHash, ops);
  commit.bindFunction(binding);
  const deployment = { fc_status: "live", fc_endpoint: "https://fn.example.test" };
  await commit.finish(db, deployment);
  assert.deepEqual(calls, [{
    name: "environment_operation",
    args: {
      p_user: "user", p_app: "app", p_environment: "test", p_action: "finish",
      p_input: { ...fence, attempt: "attempt-1", revision, requestHash, status: "succeeded", deployment, functionBinding: binding },
    },
  }]);
});

test("B2 failed finish rejects mismatched credentials or environment before RPC", async () => {
  const { db, ops, calls } = fixture();
  const stale = { code: "stale_environment_operation" };
  assert.throws(() => environmentCommit(fence, "wrong", "attempt-1", revision, requestHash, ops), stale);
  assert.throws(() => environmentCommit(fence, "deploy-token", "attempt-2", revision, requestHash, ops), stale);
  for (const mismatch of [{ appId: "other" }, { environmentId: "prod" }]) {
    const commit = environmentCommit({ ...fence, ...mismatch }, "deploy-token", "attempt-1", revision, requestHash, ops);
    await assert.rejects(commit.finish(db), stale);
  }
  assert.deepEqual(calls, []);
});
