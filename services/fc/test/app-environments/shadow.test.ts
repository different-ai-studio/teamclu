import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, type Snapshot } from "../../src/lib/app-environments/classify.js";
import { stage } from "../../src/lib/app-environments/shadow.js";

const env = "11223344-0000-4000-8000-000000000001";
const app = "11223344-0000-4000-8000-000000000002";
const other = "11223344-0000-4000-8000-000000000003";
const config = { auth: "none", variablesRevision: null, privateValue: "never_print" } as const;
const resource = {
  kind: "function",
  account: "account",
  region: "region",
  id: "fc/one",
  versions: [{ key: "never_print" }],
} as const;
const snapshot = {
  deployment: "dev",
  appId: app,
  orgId: other,
  sourceRevision: "a".repeat(64),
  profile: null,
  status: "deploy_error",
  provision: "ready",
  resources: [resource],
  historical: { id: "receipt-1", config, revision: null, recovery: "retained_instance" },
  runtime: { state: "serving", id: "receipt-1" },
  latestAttempt: { id: "receipt-2", result: "failed" },
  repository: { state: "verified", defaultBranch: "master", heads: { master: "abc" } },
  current: { ...config, auth: "platform" },
  operations: [],
  conflicts: [],
  grants: [],
  audit: { grants: ["never_print"] },
} as const;
const ready = classify(snapshot);

test("a1_shadow T01–02 repeated calls send only ready, redacted evidence to the one RPC", async () => {
  const calls = [];
  const rpc = async (name, args) => {
    calls.push({ name, args });
    return { data: env, error: null };
  };
  for (let i = 0; i < 2; i++) assert.equal(await stage(snapshot, ready, rpc), env);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  const { name, args } = calls[0];
  assert.equal(name, "stage_app_environment");
  assert.equal(args.p_app_id, app);
  assert.equal(args.p_revision, snapshot.sourceRevision);
  assert.equal(args.p_plan.historical.recovery, "retained_instance");
  assert.equal(args.p_plan.servingId, "receipt-1");
  assert.equal(args.p_plan.attemptId, "receipt-2");
  assert.equal(args.p_plan.branch, "master");
  assert.doesNotMatch(JSON.stringify(calls), /never_print|audit|versions|grants/);
});

test("a1_shadow T03 rejects stale or non-ready decisions before I/O", async () => {
  let calls = 0;
  const rpc = async () => {
    calls++;
    return { data: env, error: null };
  };
  const pending: Snapshot = { ...snapshot, operations: ["copy"] };
  await assert.rejects(stage(pending, ready, rpc), /not_ready/);
  await assert.rejects(stage(snapshot, { ...ready, disposition: "wait" }, rpc), /not_ready/);
  await assert.rejects(stage(snapshot, { ...ready, branch: "other" }, rpc), /not_ready/);
  assert.equal(calls, 0);
});

test("a1_shadow T04–06 interrupted app can resume independently without external writes", async () => {
  const calls = [];
  const rpc = async (name, args) => {
    calls.push([name, args.p_app_id]);
    if (calls.length === 2) throw Error("never_print");
    return { data: args.p_app_id === app ? env : other, error: null };
  };
  const second = { ...snapshot, appId: other };
  assert.equal(await stage(snapshot, ready, rpc), env);
  await assert.rejects(stage(second, ready, rpc), /^Error: shadow_stage_failed$/);
  assert.equal(await stage(second, ready, rpc), other);
  assert.equal(await stage(snapshot, ready, rpc), env);
  assert.deepEqual(
    calls,
    [app, other, other, app].map((id) => ["stage_app_environment", id]),
  );
  await assert.rejects(
    stage(snapshot, ready, async () => ({ data: env, error: { message: "never_print" } })),
    /stage_failed/,
  );
  await assert.rejects(
    stage(snapshot, ready, async () => ({ data: "invalid", error: null })),
    /stage_failed/,
  );
});

test("a1_shadow platform pin mismatch makes no request and default writer sends just one RPC", async (t) => {
  const values = {
    APP_INVENTORY_PINS: JSON.stringify({ dev: { platform: "https://dev.invalid" } }),
    SUPABASE_URL: "https://prod.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "test-only",
  };
  const old = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(values)) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  Object.assign(process.env, values);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push([String(url), options.method, options.body]);
    return new Response(JSON.stringify(env), { headers: { "Content-Type": "application/json" } });
  });
  await assert.rejects(stage(snapshot, ready), /stage_failed/);
  assert.equal(calls.length, 0);
  process.env.SUPABASE_URL = "https://dev.invalid";
  assert.equal(await stage(snapshot, ready), env);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ["https://dev.invalid/rest/v1/rpc/stage_app_environment", "POST"]);
  assert.doesNotMatch(calls[0][2], /never_print|audit|versions|grants/);
});
