import assert from "node:assert/strict";
import test from "node:test";
import { readEnvironmentSnapshot, assertSnapshotCurrent } from "../../src/lib/app-environments/snapshot.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const facts = {
  appId: id(1), appEnvironmentId: id(2), teamId: id(3), effectiveRole: "none",
  lifecycle: "active", frozen: false, protected: false, currentDeploymentId: null,
  generation: "9007199254740993", bindingRevision: "4", gatewayEnvironmentIds: [id(6), id(7)],
  revision: `[1,"${id(1)}","${id(2)}","4","9007199254740993",null]`,
};
const transaction = (snapshot: unknown) => ({
  actorId: id(4), query: async () => ({ rows: [{ snapshot }] }),
});
test("server facts preserve bigint precision and opaque revision", async () => {
  const snapshot = await readEnvironmentSnapshot(transaction(facts), id(4), id(1), id(2));
  assert.deepEqual(snapshot, facts);
  await assert.rejects(assertSnapshotCurrent(transaction({ ...facts, effectiveRole: "read" }), snapshot),
    { statusCode: 409 });
});
test("mixed IDs, missing policies, malformed revision and ambiguous associations fail closed", async () => {
  for (const change of [{ appId: id(8) }, { appEnvironmentId: id(9) }, { protected: null }, { frozen: 0 },
    { lifecycle: "other" }, { effectiveRole: "root" }, { generation: 1 }, { bindingRevision: "04" },
    { revision: "wrong" }, { gatewayEnvironmentIds: [id(6), id(6)] }, { gatewayEnvironmentIds: [id(7), id(6)] }]) {
    await assert.rejects(readEnvironmentSnapshot(transaction({ ...facts, ...change }), id(4), id(1), id(2)));
  }
  await assert.rejects(readEnvironmentSnapshot(transaction(facts), id(5), id(1), id(2)));
});
