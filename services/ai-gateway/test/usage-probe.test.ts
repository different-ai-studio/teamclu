import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCatalog } from "../src/catalog.js";
import { KeyPools } from "../src/key-pool.js";
import { parseOpenCodeGoUsageResponse, startUsageProbes } from "../src/usage-probe.js";

const OPENCODE_YAML = `
providers:
  opencode_go:
    api_base: https://opencode.ai/inference/go/openai/v1
    api_key_env: OPENCODE_GO_API_KEY
    usage_mode: always
    usage_probe:
      kind: opencode_go
      url: https://opencode.ai/inference/go/v1/usage
      interval_seconds: 60
      soft_limit_percent: 85
backend_models:
  oc-ds-flash:
    provider: opencode_go
    upstream_model: deepseek-v4.1-flash
    default_max_output_tokens: 16000
public_models:
  default:
    name: 标准
    routing: priority
    pricing: { input_per_1m_credits: 1000000, output_per_1m_credits: 4000000 }
    routes: [{ backend: oc-ds-flash }]
  pro:
    name: 高级
    routing: failover
    pricing: { input_per_1m_credits: 4000000, output_per_1m_credits: 16000000 }
    routes: [{ backend: oc-ds-flash }]
  max:
    name: 旗舰
    routing: failover
    pricing: { input_per_1m_credits: 16000000, output_per_1m_credits: 64000000 }
    routes: [{ backend: oc-ds-flash }]
`;

test("parseCatalog accepts opencode_go provider with usage_probe and rejects invalid config", () => {
  const env = { OPENCODE_GO_API_KEY: "oc_sk_key_one,oc_sk_key_two" } as NodeJS.ProcessEnv;
  const cat = parseCatalog(OPENCODE_YAML, env);
  assert.equal(cat.providers.opencode_go.usage_probe?.kind, "opencode_go");
  assert.equal(cat.providers.opencode_go.usage_probe?.soft_limit_percent, 85);

  assert.throws(
    () => parseCatalog(OPENCODE_YAML.replace("kind: opencode_go", "kind: unknown"), env),
    /usage_probe\.kind/,
  );
  assert.throws(
    () => parseCatalog(OPENCODE_YAML.replace("soft_limit_percent: 85", "soft_limit_percent: 100"), env),
    /soft_limit_percent/,
  );
  assert.throws(
    () => parseCatalog(OPENCODE_YAML.replace("interval_seconds: 60", "interval_seconds: 5"), env),
    /interval_seconds/,
  );
});

test("parseOpenCodeGoUsageResponse parses live rolling/weekly/monthly structure", () => {
  const snap = parseOpenCodeGoUsageResponse(
    {
      usage: {
        rolling: { status: "ok", percent: 0, resetsAt: "2026-12-30T08:36:47.000Z" },
        weekly: { status: "ok", percent: 47, resetsAt: "2027-01-04T00:00:00.000Z" },
        monthly: { status: "ok", percent: 75, resetsAt: "2027-01-15T09:53:54.000Z" },
      },
    },
    "2026-12-30T05:30:00.000Z",
  );
  assert.equal(snap.error, null);
  assert.equal(snap.maxPercent, 75);
  assert.equal(snap.rolling?.percent, 0);
  assert.equal(snap.weekly?.percent, 47);
  assert.equal(snap.monthly?.percent, 75);
  assert.equal(snap.exhaustedResetsAt, null);
});

test("usage probe routes to cooler keys first, drains above soft limit, benches at 100% until resetsAt, and never leaks secrets", async () => {
  const nowMs = Date.parse("2026-12-30T06:00:00.000Z");
  const env = { OPENCODE_GO_API_KEY: "oc_sk_hot_key_1111,oc_sk_cool_key_2222" } as NodeJS.ProcessEnv;
  const cat = parseCatalog(OPENCODE_YAML, env);
  const pools = new KeyPools(cat, env, () => nowMs);

  let mode: "drain" | "exhausted" | "recovered" | "error" = "drain";
  const fakeFetch: typeof fetch = async (_url, init) => {
    const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
    const isHot = auth.includes("oc_sk_hot_key_1111");
    if (mode === "error" && isHot) {
      return new Response("upstream down", { status: 503 });
    }
    if (mode === "exhausted" && isHot) {
      return new Response(
        JSON.stringify({
          usage: {
            rolling: { status: "limit", percent: 100, resetsAt: "2026-12-30T08:00:00.000Z" },
            weekly: { status: "ok", percent: 55, resetsAt: "2027-01-04T00:00:00.000Z" },
            monthly: { status: "ok", percent: 60, resetsAt: "2027-01-15T00:00:00.000Z" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (mode === "recovered" && isHot) {
      return new Response(
        JSON.stringify({
          usage: {
            rolling: { status: "ok", percent: 5, resetsAt: "2026-12-30T13:00:00.000Z" },
            weekly: { status: "ok", percent: 55, resetsAt: "2027-01-04T00:00:00.000Z" },
            monthly: { status: "ok", percent: 60, resetsAt: "2027-01-15T00:00:00.000Z" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    // drain mode: hot key is at 90% (>= 85% soft limit), cool key is at 20%
    return new Response(
      JSON.stringify({
        usage: {
          rolling: { status: "ok", percent: isHot ? 90 : 20, resetsAt: "2026-12-30T10:00:00.000Z" },
          weekly: { status: "ok", percent: isHot ? 50 : 10, resetsAt: "2027-01-04T00:00:00.000Z" },
          monthly: { status: "ok", percent: isHot ? 60 : 15, resetsAt: "2027-01-15T00:00:00.000Z" },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const handle = startUsageProbes(cat, pools, {
    fetchImpl: fakeFetch,
    now: () => nowMs,
    immediate: false,
  });
  try {
    await handle.pollOnce();

    // Cool key (20%) must come before hot key (90% draining) despite lower priority position.
    const ordered = pools.candidates("opencode_go", "deepseek-v4.1-flash");
    assert.equal(ordered.length, 2);
    assert.equal(ordered[0].hint, "…2222");
    assert.equal(ordered[1].hint, "…1111");

    const snap = pools.snapshot();
    const rawJson = JSON.stringify(snap);
    assert.ok(!rawJson.includes("oc_sk_hot_key_1111"), "snapshot must never expose raw keys");
    assert.ok(!rawJson.includes("oc_sk_cool_key_2222"), "snapshot must never expose raw keys");

    const oc = snap.find((p) => p.providerId === "opencode_go")!;
    assert.equal(oc.apiBase, "https://opencode.ai/inference/go/openai/v1");
    assert.equal(oc.apiKeyEnv, "OPENCODE_GO_API_KEY");
    assert.equal(oc.usageProbe?.softLimitPercent, 85);
    assert.equal(oc.backends.length, 1);
    assert.equal(oc.backends[0].routes.length, 3);
    const hotSnap = oc.keys.find((k) => k.hint === "…1111")!;
    assert.equal(hotSnap.draining, true);
    assert.equal(hotSnap.usage?.maxPercent, 90);

    // At 100%, hot key is benched until exact resetsAt (2026-12-30T08:00:00.000Z).
    mode = "exhausted";
    await handle.pollOnce();
    const onlyCool = pools.candidates("opencode_go", "deepseek-v4.1-flash");
    assert.equal(onlyCool.length, 1);
    assert.equal(onlyCool[0].hint, "…2222");
    const benchedSnap = pools.snapshot()[0].keys.find((k) => k.hint === "…1111")!;
    assert.equal(benchedSnap.cooldowns[0]?.active, true);
    assert.equal(benchedSnap.cooldowns[0]?.until, "2026-12-30T08:00:00.000Z");

    // Transient probe error preserves last-known window readings while surfacing error.
    mode = "error";
    await handle.pollOnce();
    const errSnap = pools.snapshot()[0].keys.find((k) => k.hint === "…1111")!;
    assert.equal(errSnap.usage?.error, "HTTP 503");
    assert.equal(errSnap.usage?.rolling?.percent, 100);

    // Once quota resets (< 100% and ok), probe cooldown clears automatically.
    mode = "recovered";
    await handle.pollOnce();
    const bothBack = pools.candidates("opencode_go", "deepseek-v4.1-flash");
    assert.equal(bothBack.length, 2);
  } finally {
    handle.stop();
  }
});
