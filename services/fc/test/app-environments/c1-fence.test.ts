import { strict as assert } from "node:assert";
import test from "node:test";
import { environmentOperations } from "../../src/lib/app-environments/operations.js";

const scope = { appId: "app", environmentId: "env", mode: "active" } as const;
const target = { appId: "app", environmentId: "env", accountId: "123", region: "cn-hangzhou", functionId: "fn", functionName: "test" };
const fence = { appId: "app", environmentId: "env", operationId: "op", generation: "9007199254740993", attemptId: null, token: null };
function client(data: unknown) {
  const calls: [string, Record<string, unknown>][] = [];
  return { calls, async rpc(name: string, args: Record<string, unknown>) {
    calls.push([name, args]);
    return { data, error: null };
  }};
}
test("FC admission defaults closed, rejects missing and cross-target identities before RPC", async () => {
  const db = client(fence);
  assert.throws(() => environmentOperations(db, "u", { ...scope, environmentId: null }));
  await assert.rejects(environmentOperations(db,"u",scope).beginFcOperation(target,"adopt","k","0"));
  const ops = environmentOperations(db,"u",scope,{ enabledKinds: ["adopt"] });
  for (const change of [{ appId: "other" }, { environmentId: "" }, { functionId: "" }]) {
    await assert.rejects(ops.beginFcOperation({ ...target, ...change },"adopt","k","0"));
  }
  await assert.rejects(ops.beginFcOperation(target,"gc","k","0"));
  await assert.rejects(ops.beginFcOperation(target,"adopt","k","01","1"));
  await assert.rejects(ops.beginFcOperation(target,"adopt","k","0"));
  await assert.rejects(ops.beginFcOperation(target,"adopt","k","0","01"));
  await assert.rejects(ops.readFcMode("other"));
  assert.deepEqual(db.calls, []);
});
test("FC admission pins target and keeps bigint generation exact", async () => {
  const db = client(fence);
  const ops = environmentOperations(db,"u",scope,{ enabledKinds: ["rollback"] });
  assert.deepEqual(await ops.beginFcOperation(target,"rollback","k","9007199254740992"), fence);
  assert.deepEqual(db.calls, [["begin_fc_operation", { p_user:"u", p_app:"app", p_environment:"env",
    p_target:target, p_kind:"rollback", p_key:"k", p_generation:"9007199254740992" }]]);
  for (const change of [{ generation:"2" }, { appId:"other" }, { attemptId:"deploy" }, { token:"token" }]) {
    const bad = environmentOperations(client({...fence, ...change}),"u",scope,{ enabledKinds: ["rollback"] });
    await assert.rejects(bad.beginFcOperation(target,"rollback","k","9007199254740992"));
  }
});
test("removing admission never masks persistent mode, missing evidence fails closed", async () => {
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
