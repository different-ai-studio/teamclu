import { strict as assert } from "node:assert";
import test from "node:test";
import { environmentOperations } from "../../src/lib/app-environments/operations.js";

const scope = { appId: "app", environmentId: "env", mode: "active" } as const;
const fence = { appId: "app", environmentId: "env", operationId: "op", generation: "9007199254740993", attemptId: null, token: null };
function client(data: unknown) {
  const calls: [string, Record<string, unknown>][] = [];
  return { calls, async rpc(name: string, args: Record<string, unknown>) {
    calls.push([name, args]);
    return { data, error: null };
  }};
}
test("baseline accepts only the existing B1 deployment fence, even above Number.MAX_SAFE_INTEGER", async () => {
  const db = client({ phase: "publish" });
  assert.throws(() => environmentOperations(db, "u", { ...scope, environmentId: null }));
  const ops = environmentOperations(db, "u", scope);
  const deploy = { ...fence, attemptId: "attempt", token: "token" };
  for (const change of [{ appId: "other" }, { environmentId: "" }, { generation: "01" },
    { operationId: "" }, { attemptId: null }, { token: null }]) {
    await assert.rejects(ops.baseline({ ...deploy, ...change }, "publish", {}));
  }
  assert.equal(db.calls.length, 0);
  await ops.baseline(deploy, "publish", {});
  assert.deepEqual(db.calls, [["fc_baseline", { p_user: "u", p_app: "app", p_environment: "env",
    p_fence: deploy, p_step: "publish", p_input: {} }]]);
});
test("persistent mode is mandatory, missing evidence fails closed", async () => {
  for (const mode of ["legacy", "adopting", "stable"]) {
    assert.equal(await environmentOperations(client(mode),"u",scope).readFcMode("env"), mode);
  }
  for (const mode of [null,"unknown"]) {
    await assert.rejects(environmentOperations(client(mode),"u",scope).readFcMode("env"));
  }
});

test("a non-deployment fence cannot create the old deploy finalizer even with matching null fields", async () => {
  const { environmentCommit } = await import("../../src/lib/app-environments/fence.js");
  const ops = environmentOperations(client(null), "u", scope);
  assert.throws(() => environmentCommit(fence, fence.token, fence.attemptId, "rev", "digest", ops),
    /no longer owns/);
});
