import assert from "node:assert/strict";
import test from "node:test";
import { buildApiReader } from "../../src/lib/app-environments/api.js";

const [a, b, g, h, r, s] = [1, 2, 3, 4, 5, 6].map((i) => "00000000-0000-0000-00a1-00000000000" + i);
const platform = "https://fixture.invalid";
const first = {
  routeId: r,
  gatewayId: g,
  providerAppId: b,
  method: "GET",
  path: "/internal/api/v1/items",
  enabled: true,
  intended: [a, b],
  actual: [a],
};
const second = { ...first, routeId: s, gatewayId: h, enabled: false, actual: [] };
const evidence = {
  appId: a,
  appIds: [a, b],
  revision: "a".repeat(64),
  state: "ready",
  gateways: [g, h],
  edges: [first, second],
  staged: true,
};
test("a1_api dual gateway / partial, disabled and fail closed", async () => {
  let data: unknown = evidence;
  const reader = buildApiReader("dev", {
    platform,
    rpc: async (name, args) => {
      assert.equal(name, "app_environment_api_evidence");
      assert.equal(args.p_app_id, a);
      return { data, error: null };
    },
  });
  assert.deepEqual(await reader(a), evidence);
  for (const patch of [{ state: "wait" }, { edges: [], gateways: [] }]) {
    data = { ...evidence, ...patch };
    assert.deepEqual(await reader(a), data);
  }
  data = { ...evidence, state: "block" };
  assert.deepEqual(await reader(a), { state: "block" });
  for (const patch of [
    { gateways: [h] },
    { edges: [first, { ...second, actual: [a] }] },
    { edges: [{ ...first, intended: [] }] },
    { appId: b },
  ]) {
    data = { ...evidence, ...patch };
    await assert.rejects(reader(a), /^Error: api_probe_failed$/);
  }
});

test("a1_api RPC failures cannot establish absence", async () => {
  for (const rpc of [
    async () => ({ data: evidence, error: "unavailable" }),
    async () => ({ data: { ...evidence, state: "absent" }, error: null }),
    async () => {
      throw Error("opaque upstream detail");
    },
  ]) {
    await assert.rejects(buildApiReader("prod", { platform, rpc })(a), /^Error: api_probe_failed$/);
  }
});

test("legacy evidence rejects scoped route data without full binding verification", async () => {
  const reader = buildApiReader("dev", {
    platform,
    rpc: async () => ({ data: { ...evidence, edges: [{ ...first, version: 2, targetAppEnvironmentId: h }] }, error: null }),
  });
  await assert.rejects(reader(a), /api_probe_failed/);
});
