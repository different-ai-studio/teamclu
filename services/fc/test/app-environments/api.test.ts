import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
test("a1_api dual gateway / partial, disabled and fail closed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "api-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "proof.json");
  let data: unknown = evidence;
  const calls: string[] = [];
  const reader = buildApiReader("dev", {
    platform,
    file,
    rpc: async (name, args) => {
      calls.push(name);
      assert.equal(args.p_app_id, a);
      return { data, error: null };
    },
  });
  const { staged, ...body } = evidence;
  const proof = { ...body, deployment: "dev", platform, observedAt: new Date().toISOString() };
  async function check(patch: object, expected: string) {
    await writeFile(file, JSON.stringify([{ ...proof, ...patch }]), { mode: 0o600 });
    assert.equal((await reader(a)).state, expected);
  }
  assert.equal((await reader(a)).state, "block");
  await check({}, "ready");
  const audit = buildApiReader("dev", { platform, file, rpc: async () => ({ data, error: null }) }, { runId: "run1" });
  assert.equal((await audit(a)).state, "block");
  for (const runId of ["other", "run1"]) {
    await writeFile(file, JSON.stringify([{ ...proof, runId }]));
    assert.equal((await audit(a)).state, runId === "run1" ? "ready" : "block");
  }
  await check({ platform: "https://other.invalid" }, "block");
  await check({ deployment: "prod" }, "block");
  await check({ observedAt: "2000-01-01T00:00:00.000Z" }, "block");
  await check({ revision: "b".repeat(64) }, "block");
  await check({ edges: [first, { ...second, actual: [a] }] }, "block");
  await check({ gateways: [h] }, "block");
  await check({ edges: [{ ...first, actual: [a, b] }, second] }, "block");
  data = { ...evidence, state: "wait" };
  await check({}, "wait");
  data = { ...evidence, edges: [], gateways: [] };
  const unconfigured = buildApiReader("dev", { platform, rpc: async () => ({ data, error: null }) });
  assert.equal((await unconfigured(a)).state, "block");
  // Losing platform rows must not hide a gateway that still grants access.
  await check({}, "block");
  await rm(file);
  assert.equal((await reader(a)).state, "block");
  for (const empty of ["", "  ", "[]"]) {
    await writeFile(file, empty, { mode: 0o600 });
    assert.equal((await reader(a)).state, "block");
  }
  await check({ edges: [], gateways: [] }, "ready");
  data = null;
  await check({}, "block");
  assert.deepEqual([...new Set(calls)], ["app_environment_api_evidence"]);
});

test("a1_api RPC failures cannot establish absence", async () => {
  for (const rpc of [
    async () => ({ data: evidence, error: "unavailable" }),
    async () => ({ data: { ...evidence, state: "absent" }, error: null }),
    async () => {
      throw Error("opaque upstream detail");
    },
  ]) {
    assert.deepEqual(await buildApiReader("prod", { platform, rpc })(a), { state: "block" });
  }
});
