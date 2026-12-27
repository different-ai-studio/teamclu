import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compare, reconcile, type Snapshot, type Target } from "../../src/lib/app-environments/audit.js";
import { buildApiReader, type ApiEvidence } from "../../src/lib/app-environments/api.js";
import { auditRun } from "../../src/lib/app-environments/audit-run.js";
import { run, type Services } from "../../src/lib/app-environments/cli.js";

const [a, b, id, other, team, org, gateway, route] = [1, 2, 3, 4, 5, 6, 7, 8].map(
  (n) => "00000000-0000-0000-00a1-00000000000" + n,
);
const hash = "a".repeat(64),
  secret = "secret-sentinel",
  platform = "https://fixture.invalid";
const current = { auth: "platform" as const, variablesRevision: null, credentialRefs: [hash] };
const edge = {
  routeId: route,
  gatewayId: gateway,
  providerAppId: a,
  method: "GET",
  path: "/api",
  enabled: true,
  intended: [b],
  actual: [],
};
function api(appId: string, ready = true, staged = true): ApiEvidence {
  return {
    appId,
    appIds: [a, b],
    gateways: [gateway],
    edges: [edge],
    revision: ready ? hash : "b".repeat(64),
    state: ready ? "ready" : "wait",
    staged,
  };
}
function target(appId = a, mapped = true): Target {
  const initialId = mapped ? (appId === a ? id : other) : null;
  return {
    appId,
    initialId,
    count: mapped ? 1 : 0,
    defaultId: initialId,
    workId: initialId,
    multi: false,
    mode: "legacy",
    phase: mapped ? "shadow" : null,
    cutover: mapped ? 0 : null,
    revision: mapped ? hash : null,
    code: mapped ? "e-000000000000" : null,
    lifecycle: mapped ? "active" : null,
    branch: mapped ? "main" : null,
    generation: mapped ? 0 : null,
    bindingRevision: mapped ? 0 : null,
    current: mapped ? current : null,
    deployed: null,
    historicalId: null,
    recovery: null,
    servingId: null,
    attemptId: null,
    configValid: mapped ? true : null,
    bindings: mapped
      ? [
          {
            kind: "cron",
            id: appId,
            locator: "cron:" + appId,
            account: "platform",
            region: "",
            prefix: "",
            profile: null,
            exclusive: true,
            manager: "legacy",
            generation: 0,
            hasCredential: false,
            evidence: { version: "disabled" },
          },
        ]
      : [],
    deployments: [],
    targetRevision: hash,
  };
}
function snap(appId = a, mapped = false): Snapshot {
  return {
    appId,
    orgId: org,
    teamId: team,
    deployment: "dev",
    sourceRevision: hash,
    profile: null,
    status: null,
    provision: "ready",
    resources: [{ kind: "cron", id: appId, version: "disabled" }],
    operations: [],
    conflicts: [],
    historical: null,
    runtime: { state: "absent" },
    latestAttempt: null,
    current: structuredClone(current),
    repository: { state: "verified", defaultBranch: "main", heads: { main: secret } },
    grants: [],
    audit: {
      creator: null,
      access: [],
      members: [],
      delegates: [],
      vars: [],
      history: [],
      effective: [],
      repository: "verified",
      failures: [],
    },
    target: target(appId, mapped),
    api: api(appId, mapped, mapped),
  };
}

test("a1_audit T01 reject missing or duplicate environments and changed defaults", () => {
  for (const patch of [
    { count: 2 },
    { count: 0 },
    { workId: other },
    { defaultId: other },
    { initialId: other },
    { revision: null },
  ]) {
    const after = snap(a, true);
    Object.assign(after.target, patch);
    assert.equal(compare(snap(), after, id).status, "FAILED");
  }
  assert.equal(compare(snap(), snap(a, true), id).status, "PASS");
});
test("a1_audit T02 reject unexpected deployment, latest attempt and failed probes", () => {
  for (const patch of [
    { servingId: b },
    { attemptId: b },
    { deployments: [{ id: b }] },
    { configValid: false },
  ]) {
    const after = snap(a, true);
    Object.assign(after.target, patch);
    assert.equal(compare(snap(), after, id).status, "FAILED");
  }
  const after = snap(a, true);
  after.audit.failures.push("compute");
  assert.equal(compare(snap(), after, id).status, "FAILED");
});
test("a1_audit T03 historical exception must be unchanged", () => {
  const before = snap(),
    after = snap(a, true);
  before.repository = after.repository = { state: "empty" };
  before.audit.repository = after.audit.repository = "empty";
  after.target.branch = null;
  assert.equal(compare(before, after, id).status, "PASS_WITH_WARNINGS");
  after.audit.repository = "unreadable";
  assert.equal(compare(before, after, id).status, "FAILED");
});
test("a1_audit T04 independent binding, account and credential references", () => {
  for (const patch of [
    { account: "other" },
    { prefix: "wrong" },
    { hasCredential: true },
    { evidence: { version: "enabled" } },
  ]) {
    const after = snap(a, true);
    Object.assign(after.target.bindings[0], patch);
    assert.equal(compare(snap(), after, id).status, "FAILED");
  }
});
test("a1_audit T05 T06 redact all values and preserve ordering of history only", () => {
  const before = snap(),
    after = snap(a, true);
  before.audit.vars = [hash, "b".repeat(64)];
  after.audit.vars = [...before.audit.vars].reverse();
  assert.equal(compare(before, after, id).status, "PASS");
  before.audit.history = [a, b].map((id) => ({ id, kind: "deploy", status: "succeeded" }));
  after.audit.history = [...before.audit.history].reverse();
  const result = compare(before, after, id);
  assert.equal(result.status, "FAILED");
  assert.ok(!JSON.stringify(result).includes(secret));
});
test("a1_audit T07 T08 T09 T10 access expansion, changed resources, tasks and gateway", () => {
  for (const resource of [
    { kind: "cron", id: a, version: "enabled" },
    { kind: "endpoint", id: "changed.example" },
  ] as const) {
    const changed = snap(a, true);
    changed.resources = [resource];
    assert.equal(compare(snap(), changed, id).status, "FAILED");
  }
  const after = snap(a, true);
  after.audit.effective.push({ userId: a, direct: "admin", inherited: null, delegated: false });
  assert.equal(compare(snap(), after, id).status, "FAILED");
  assert.equal(compare(snap(), { ...snap(a, true), api: { state: "block" } }, id).status, "BLOCKED");
  const expanded = snap(a, true);
  expanded.api = { ...api(a), edges: [{ ...edge, actual: [b] }] };
  assert.equal(compare(snap(), expanded, id).status, "FAILED");
});

test("a1_audit native identity from inventory must match the creation mapping", () => {
  const native = snap(a, true);
  Object.assign(native.target, { mode: "environment_code", phase: "active", revision: "creation-v1" });
  native.native = { initialId: id, code: native.target.code };
  assert.equal(compare(native, structuredClone(native), id).status, "PASS");
  for (const identity of [undefined, { initialId: other, code: native.target.code }]) {
    const changed = structuredClone(native);
    changed.native = identity;
    assert.equal(compare(native, changed, id).status, "FAILED");
  }
});

test("a1_audit inventory, shadow and verify need no external observation files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "a1-")),
    out = join(dir, "out"),
    checkpointDir = join(dir, "private");
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const d of [out, checkpointDir]) await mkdir(d, { mode: 0o700 });
  const env = {
    SUPABASE_URL: platform,
    APP_ENVIRONMENT_AUDIT_KEY: "d".repeat(64),
    APP_INVENTORY_PINS: JSON.stringify({
      dev: {
        platform,
        checkpointDir,
        profiles: { default: {} },
        commit: "a".repeat(40),
        buildDigest: hash,
      },
    }),
  };
  const ids = [a, b],
    mapped = new Set<string>(),
    calls: string[] = [];
  let staged = false,
    tampered = false;
  const stop = new AbortController();
  const services: Services = {
    read: async (id) => snap(id),
    gateways: async () => {
      throw Error("only activation checks live gateways");
    },
    inventory: async () => ({ snapshots: ids.map((x) => snap(x)), orphans: [] }),
    target: async (x) => ({ ...target(x, mapped.has(x)), ...(tampered ? { workId: null } : {}) }),
    api: buildApiReader("dev", {
      platform,
      rpc: async (_, args) => ({ data: api(args.p_app_id, mapped.size === 2, staged), error: null }),
    }),
    stage: async (s) => {
      stop.abort();
      calls.push(s.appId);
      mapped.add(s.appId);
      return s.appId === a ? id : other;
    },
    stageEdges: async (group) => {
      calls.push(group.join(","));
      staged = true;
    },
  };
  const exec = (cmd: string, ...flags: string[]) =>
    run([cmd, "--deployment", "dev", "--run-id", "run1", "--out", out, ...flags], services, env);
  assert.equal(await exec("verify"), 1);
  assert.equal(await exec("inventory", "--apply"), 1);
  assert.equal(await exec("inventory"), 0);
  assert.equal(await exec("shadow"), 0);
  assert.deepEqual(calls, []);
  assert.equal(
    await run(
      ["shadow", "--deployment", "dev", "--run-id", "run1", "--out", out, "--apply"],
      services,
      env,
      stop.signal,
    ),
    2,
  );
  assert.deepEqual(calls, [a]);
  const interrupted = JSON.parse(await readFile(join(out, "run1-shadow.json"), "utf8"));
  assert.equal(interrupted.totals.UNPROCESSED, 1);
  assert.equal(interrupted.totals.SKIPPED, 1);
  assert.equal(await exec("shadow", "--apply"), 0);
  assert.deepEqual(calls, [a, b, a + "," + b]);
  assert.equal(await exec("verify"), 0);
  for (const ext of ["json", "md"]) {
    const report = await readFile(join(out, "run1-verify." + ext), "utf8");
    for (const text of [secret, a, platform, hash]) assert.ok(!report.includes(text));
  }
  const store = await auditRun(
    { deployment: "dev", runId: "run1", command: "verify", apply: false, out },
    env,
  );
  assert.ok(await store.load("verify"));
  for (const kind of ["throw", "error", "invalid-response"]) {
    await t.test("gateway " + kind + " stops before probing second app", async () => {
      const probes: string[] = [];
      const original = services.api;
      services.api = buildApiReader("dev", {
        platform,
        rpc: async (_, args) => {
          probes.push(args.p_app_id);
          if (kind === "throw") throw Error(secret);
          if (kind === "error") return { data: null, error: secret };
          return { data: { appId: args.p_app_id }, error: null };
        },
      });
      try {
        assert.equal(await exec("verify"), 1);
        assert.deepEqual(probes, [a]);
        const report = JSON.parse(await readFile(join(out, "run1-verify.json"), "utf8"));
        assert.deepEqual(
          report.rows.map((row) => row.status),
          ["FAILED", "UNPROCESSED"],
        );
        assert.ok(!JSON.stringify(report).includes(secret));
      } finally {
        services.api = original;
      }
    });
  }
  await t.test("failed Markdown write cannot publish acceptance", async () => {
    assert.equal(await exec("verify"), 0);
    const md = join(out, "run1-verify.md");
    await rm(md);
    await mkdir(md);
    try {
      assert.equal(await exec("verify"), 1);
      await assert.rejects(store.load("verify"));
    } finally {
      await rm(md, { recursive: true });
    }
  });
  await t.test("unreadable baseline invalidates previous acceptance", async () => {
    assert.equal(await exec("verify"), 0);
    const path = join(checkpointDir, "run1.inventory.json");
    const previous = await readFile(path, "utf8");
    await writeFile(path, "{}");
    try {
      assert.equal(await exec("verify"), 1);
      await assert.rejects(store.load("verify"));
    } finally {
      await writeFile(path, previous);
    }
  });
  await t.test("failed service initialization invalidates previous acceptance", async () => {
    assert.equal(await exec("verify"), 0);
    const previous = process.env.SUPABASE_URL;
    delete process.env.SUPABASE_URL;
    try {
      assert.equal(
        await run(["verify", "--deployment", "dev", "--run-id", "run1", "--out", out], undefined, env),
        1,
      );
      await assert.rejects(store.load("verify"));
    } finally {
      if (previous !== undefined) process.env.SUPABASE_URL = previous;
    }
  });
  await t.test("missing output directory invalidates previous acceptance", async () => {
    assert.equal(await exec("verify"), 0);
    assert.equal(
      await run(
        ["verify", "--deployment", "dev", "--run-id", "run1", "--out", join(dir, "missing")],
        services,
        env,
      ),
      1,
    );
    await assert.rejects(store.load("verify"));
  });
  const old = env.SUPABASE_URL;
  env.SUPABASE_URL = "https://other.invalid";
  assert.equal(await exec("verify"), 1);
  env.SUPABASE_URL = old;
  tampered = true;
  assert.equal(await exec("verify"), 1);
  tampered = false;
  ids.pop();
  assert.equal(await exec("verify"), 1);
  ids.push(b);
  await writeFile(join(checkpointDir, "run1.inventory.json"), "{}");
  assert.equal(await exec("verify"), 1);
  assert.equal(await exec("inventory"), 1);
});

test("a1_audit active G3 preserves original deployment, failed attempt and auth delta", () => {
  const before = snap(),
    after = snap(a, true);
  for (const s of [before, after]) {
    s.status = "deploy_error";
    s.historical = {
      id: a,
      revision: { kind: "git", value: "f".repeat(40) },
      recovery: "retained_instance",
      config: { auth: "none", variablesRevision: null },
    };
    s.runtime = { state: "serving", id: a };
    s.latestAttempt = { id: b, result: "failed" };
  }
  Object.assign(after.target, {
    phase: "active",
    generation: 1,
    cutover: 1,
    servingId: a,
    attemptId: b,
    historicalId: a,
    recovery: "retained_instance",
    deployed: { auth: "none", variablesRevision: null },
    deployments: [
      {
        id: a,
        status: "succeeded",
        git: "f".repeat(40),
        artifact: null,
        recoverable: false,
        generation: 0,
        verified: true,
        scoped: true,
      },
      {
        id: b,
        status: "failed",
        git: null,
        artifact: null,
        recoverable: false,
        generation: 0,
        verified: false,
        scoped: true,
      },
    ],
  });
  assert.equal(compare(before, after, id).status, "PASS_WITH_WARNINGS");
  Object.assign(after.target.deployments[0], { git: "e".repeat(40) });
  assert.equal(compare(before, after, id).status, "FAILED");
});
test("a1_audit cannot accept an incomplete legacy snapshot", () => {
  const before = snap(),
    after = snap(a, true);
  delete before.audit.effective;
  delete after.audit.effective;
  assert.equal(compare(before, after, id).status, "BLOCKED");
});

test("a1_audit Task 8 reserved function name and provider ID are independent", () => {
  const before = snap(),
    after = snap(a, true);
  for (const s of [before, after]) {
    s.audit.functionName = "legacy-address";
    s.resources = [{ kind: "function", account: "123", region: "cn", id: "provider", version: "345" }];
  }
  const base = {
    account: "123",
    region: "cn",
    exclusive: true,
    profile: null,
    generation: 0,
    prefix: "",
    hasCredential: false,
  };
  after.target.bindings = [
    {
      ...base,
      kind: "function",
      manager: "legacy",
      id: "provider",
      locator: "function:provider",
      evidence: { version: "345", functionName: "legacy-address" },
    },
    {
      ...base,
      kind: "function_address",
      manager: "platform",
      id: "legacy-address",
      locator: "function_address:legacy-address",
      evidence: null,
    },
  ];
  assert.equal(compare(before, after, id).status, "PASS");
  after.target.bindings.pop();
  assert.equal(compare(before, after, id).status, "FAILED");
});

test("A1 audit verifies adoption without crediting a historical release", () => {
  const before = snap(), after = snap(a, true);
  const observed = "legacy-adoption:" + "1".repeat(64);
  for (const s of [before, after]) {
    s.status = "live";
    s.historical = { id: observed, revision: null, recovery: "retained_instance", config: null };
    s.runtime = { state: "serving", id: observed, adopted: true, zipStatusMissing: true };
    s.latestAttempt = null;
  }
  Object.assign(after.target, {
    servingId: observed, historicalId: observed, attemptId: null, recovery: "retained_instance",
    deployments: [{
      id: observed, status: "succeeded", git: null, artifact: null,
      recoverable: false, generation: 0, verified: true, scoped: true,
    }],
  });
  const result = compare(before, after, id);
  assert.equal(result.status, "PASS_WITH_WARNINGS");
  assert.ok(result.reasonCodes.includes("legacy_adoption"));
  assert.ok(result.reasonCodes.includes("zip_status_missing"));
  Object.assign(after.target.deployments[0], { git: "f".repeat(40) });
  assert.equal(compare(before, after, id).status, "FAILED");
  Object.assign(after.target.deployments[0], { git: null });
  after.target.servingId = "legacy-adoption:" + "2".repeat(64);
  assert.equal(reconcile(undefined, after, undefined, false).status, "BLOCKED");
  after.target.servingId = observed;
  Object.assign(after.runtime, { zipStatusMissing: false });
  assert.equal(compare(before, after, id).status, "FAILED");
});
