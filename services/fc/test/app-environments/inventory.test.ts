import { readRepository } from "../../src/lib/forge/inventory.js";
import test from "node:test";
import assert from "node:assert/strict";
import { classify, type Snapshot } from "../../src/lib/app-environments/classify.js";
import { stage } from "../../src/lib/app-environments/shadow.js";
import { collect, collectAll } from "../../src/lib/app-environments/inventory.js";
import { buildReader, type Source } from "../../src/lib/app-environments/evidence.js";
import { listVersions, readCompute } from "../../src/lib/app-platform/aliyun/inventory.js";
import { placement } from "../../src/lib/app-environments/cloud-evidence.js";

const a = "22222222-0000-0000-0000-111111111111";
const b = "22222222-0000-0000-0000-222222222222";
const team = "33333333-0000-0000-0000-222222222222";
const account = "1234567890123456",
  region = "cn-hangzhou";
const entry = { account, region, kind: "storage" as const, id: "shared", prefix: "app-files/" + a + "/" };
function fake(appId: string): Snapshot {
  return {
    appId,
    orgId: team,
    profile: null,
    deployment: "dev",
    sourceRevision: "f".repeat(64),
    resources: [{ ...entry, prefix: "app-files/" + appId + "/" }],
    provision: "ready",
    status: null,
    historical: null,
    runtime: { state: "absent" },
    latestAttempt: null,
    current: { auth: "none", variablesRevision: null },
    repository: { state: "local" },
    operations: [],
    conflicts: [],
    grants: [],
  };
}
test("a1_inventory T04 same short ID, separate prefixes and repeated physical IDs", async () => {
  const reader = {
    page: async (cursor) =>
      cursor ? (cursor.appId === a ? [{ teamId: team, appId: b }] : []) : [{ teamId: team, appId: a }],
    read: async (id: string) => fake(id),
    orphans: async () => [],
  };
  const results = await collectAll(reader);
  assert.deepEqual(
    results.snapshots.map((s) => classify(s).disposition),
    ["ready", "ready"],
  );
  reader.read = async (id) => ({ ...fake(id), resources: [entry] });
  assert.deepEqual(
    (await collectAll(reader)).snapshots.map((s) => classify(s).disposition),
    ["block", "block"],
  );
  await assert.rejects(collect(null, a));
  await assert.rejects(collect({ read: async () => fake(b) }, a));
});
test("a1_inventory T05 default pin rejects another account or region, no fallback", async () => {
  for (const change of [{ account: "9999999999999999" }, { region: "cn-beijing" }]) {
    const reader = buildReader("dev", {
      platform: async () => source(),
      placement: () => ({ account, region }),
      storage: async () => [],
      cloud: async () => ({ resources: [{ ...entry, ...change }], runtime: { state: "absent" } }),
      catalog: async () => [],
      repository: async () => ({ state: "local" }),
    });
    assert.equal(classify(await collect(reader, a)).disposition, "block");
  }
});
function source(): Source {
  return {
    appId: a,
    teamId: team,
    orgId: team,
    revision: "1".repeat(64),
    profile: null,
    status: null,
    provision: "ready",
    auth: "none",
    credentials: [],
    history: [],
    grants: [],
    cron: [],
    operations: [],
    variables: null,
  };
}
test("a1_inventory T06 no ZIP for container, log scope, revision changed and reader error", async () => {
  let count = 0;
  const reader = buildReader("dev", {
    platform: async () => ({ ...source(), revision: (++count).toString().repeat(64) }),
    placement: () => ({ account, region }),
    storage: async () => [],
    cloud: async () => ({
      resources: [
        entry,
        { ...entry, kind: "log", prefix: a },
        { ...entry, kind: "image", id: "sha256:" + "a".repeat(64) },
      ],
      runtime: { state: "absent" },
    }),
    catalog: async () => {
      throw new Error("DO_NOT_PRINT");
    },
    repository: async () => ({ state: "local" }),
  });
  const result = await collect(reader, a);
  assert.ok(result.operations.includes("revision_changed"));
  assert.ok(result.conflicts.includes("evidence"));
  assert.ok(result.resources.some((r) => r.kind === "log"));
  assert.ok(!JSON.stringify(result).includes("DO_NOT_PRINT"));
});
test("a1_inventory T09 both ZIP layouts, delete marker and private file metadata", async () => {
  const keys = [
    "apps/" + a + "/code.zip",
    "apps/" + a + "/deploys/" + b + "/code.zip",
    "app-files/" + a + "/DO_NOT_PRINT",
  ];
  let calls = 0;
  const rows = await listVersions(
    {
      send: async (cmd) => {
        assert.equal(cmd.constructor.name, "ListObjectVersionsCommand");
        return ++calls === 1
          ? {
              Versions: keys.map((Key) => ({ Key, VersionId: "v1", Size: 3 })),
              NextKeyMarker: "k",
              NextVersionIdMarker: "v",
              IsTruncated: true,
            }
          : { DeleteMarkers: [{ Key: keys[0], VersionId: "v2", IsLatest: true }], IsTruncated: false };
      },
    },
    "bucket",
    "",
  );
  assert.equal(rows.length, 4);
  assert.equal(rows.filter((row) => row.deleted).length, 1);
  assert.ok(!JSON.stringify(rows).includes("DO_NOT_PRINT"));
  assert.ok(JSON.stringify(rows).includes(b));
});

test("a1_inventory T05 cloud checks full ARN, function identity, version, trigger and SLS without reading log entries", async () => {
  const artifact = "b".repeat(64);
  const s = {
    ...source(),
    fcFunctionName: "example",
    endpoint: "https://origin.example.test",
    runtime: "container",
  };
  const receipt = { revision: null, attempt: b, artifact, functionId: "function-1", kind: "image-sha256" };
  const body = {
    environmentVariables: { TEAMCLU_APP_ID: a, SECRET: "DO_NOT_PRINT" },
    customContainerConfig: { resolvedImageUri: "registry/private@sha256:" + artifact },
    functionArn: "acs:fc:" + region + ":" + account + ":functions/example",
    functionName: "example",
    functionId: receipt.functionId,
    state: "Active",
    lastUpdateStatus: "Successful",
    logConfig: { project: "project", logstore: "store" },
  };
  const clients = {
    getFunction: async () => ({ body }),
    getTrigger: async () => ({
      body: {
        triggerType: "http",
        triggerName: "http",
        triggerId: "trig",
        httpTrigger: { urlIntranet: s.endpoint },
      },
    }),
    getCustomDomain: async () => {
      throw Error("unexpected");
    },
  } as unknown as Parameters<typeof readCompute>[3];
  const logs = () =>
    ({
      getProject: async () => ({ body: { owner: account, region, projectName: "project" } }),
      getLogStore: async () => ({ body: { logstoreName: "store" } }),
    }) as unknown as ReturnType<Parameters<typeof readCompute>[4]>;
  const probe = () => readCompute(s, { account, region }, receipt, clients, logs);
  const live = await probe();
  assert.deepEqual(live.runtime, { state: "serving", id: b });
  assert.deepEqual(
    live.resources.map((r) => r.kind),
    ["function", "image", "log", "trigger", "endpoint"],
  );
  assert.ok(!JSON.stringify(live).includes("DO_NOT_PRINT"));
  assert.deepEqual((await readCompute(s, { account, region }, undefined, clients, logs)).runtime, {
    state: "unknown",
  });
  body.functionArn = "acs:fc:" + region + ":9999999999999999:functions/example";
  await assert.rejects(probe());
  body.functionArn = "acs:fc:" + region + ":" + account + ":functions/example";
  body.environmentVariables.TEAMCLU_APP_ID = b;
  await assert.rejects(probe());
  body.environmentVariables.TEAMCLU_APP_ID = a;
  receipt.artifact = "c".repeat(64);
  await assert.rejects(probe());
});
test("a1_inventory T04 missing named profile blocks without probing default, failures never print provider error", async () => {
  let called = false;
  const reader = buildReader("dev", {
    platform: async () => ({ ...source(), profile: "unknown" }),
    placement: () => {
      throw Error("DO_NOT_PRINT");
    },
    storage: async () => [],
    cloud: async () => {
      called = true;
      throw Error();
    },
    catalog: async () => [],
    repository: async () => ({ state: "local" }),
  });
  const result = await collect(reader, a);
  assert.equal(classify(result).disposition, "block");
  assert.equal(called, false);
  assert.ok(!JSON.stringify(result).includes("DO_NOT_PRINT"));
  await assert.rejects(
    collect(
      {
        read: async () => {
          throw Error("DO_NOT_PRINT");
        },
      },
      a,
    ),
    /^Error: inventory_source_unavailable$/,
  );
});
test("a1_inventory T04 placement preserves legacy default even when new apps go elsewhere", (t) => {
  const vars = {
    APPS_OSS_BUCKET: "original",
    APPS_OSS_ENDPOINT: "",
    APPS_ACCESS_KEY_ID: "example",
    APPS_ACCESS_KEY_SECRET: "example",
    APPS_REGION: region,
    ALIYUN_ACCOUNT_ID: account,
    APPS_FC_ENDPOINT: "",
    APPS_ALIYUN_CREDENTIAL_MODE: "",
    APPS_INFRA_ORG_PROFILES: JSON.stringify({ [team]: "other" }),
    APPS_INFRA_PROFILES: JSON.stringify({
      other: { APPS_ACCESS_KEY_ID: "other", APPS_ACCESS_KEY_SECRET: "other", APPS_OSS_BUCKET: "another" },
    }),
  };
  for (const [k, v] of Object.entries(vars)) {
    const saved = process.env[k];
    t.after(() => {
      if (saved === undefined) delete process.env[k];
      else process.env[k] = saved;
    });
    process.env[k] = v;
  }
  const pins = { profiles: { default: { account, region, bucket: "original" } } };
  assert.equal(placement(pins, null).account, account);
  assert.throws(() => placement(pins, "other"));
  assert.throws(() =>
    placement({ profiles: { default: { account: "9999999999999999", region, bucket: "original" } } }, null),
  );
});

test("a1_inventory T06 released lifecycle after failed update cannot prove a successful deployment", async () => {
  const prior = {
    attempt: b,
    revision: "f".repeat(40),
    kind: "fc-zip-checksum",
    artifact: "123",
    functionId: "fn1",
  };
  const s: Source = {
    ...source(),
    status: "deploy_error",
    endpoint: "https://origin.example.test",
    git: prior.revision,
    history: [{ id: a, kind: "deploy", status: "succeeded" }],
    attempt: a,
    priorAuth: "none",
    auth: "platform",
    deployed: "2026-10-01T10:00:00Z",
    variables: "2026-10-02T10:00:00Z",
  };
  const reader = (configured: boolean) =>
    buildReader("dev", {
      platform: async () => s,
      placement: () => ({ account, region, history: configured ? { [a]: prior } : {} }),
      storage: async () => [],
      cloud: async (_s, _p, receipt) => ({
        resources: [entry],
        runtime: receipt ? { state: "serving", id: receipt.attempt } : { state: "unknown" },
      }),
      catalog: async () => [],
      repository: async () => ({ state: "empty" }),
    });
  const result = classify(await collect(reader(true), a));
  assert.equal(result.group, "G3");
  assert.equal(result.disposition, "ready");
  assert.equal(result.servingId, b);
  assert.equal(result.attemptId, a);
  assert.ok(result.warnings.includes("auth_changed") && result.warnings.includes("variables_changed"));
  assert.equal(classify(await collect(reader(false), a)).disposition, "block");
});
test("a1_inventory T09 orphan report keeps unknown prefixes separate from blocked owners", async () => {
  const orphan = {
    account,
    region,
    bucket: "shared",
    prefix: "app-files/" + b + "/",
    versions: 2,
    deletes: 1,
  };
  const census = await collectAll({
    page: async (after) => (after ? [] : [{ appId: a, teamId: team }]),
    read: async () => ({ ...fake(a), conflicts: ["profile"], resources: [] }),
    orphans: async () => [{ ...orphan, prefix: entry.prefix }, orphan],
  });
  assert.deepEqual(census.orphans, [orphan]);
  assert.equal(census.snapshots.length, 1);
});

function fixture(s: Source) {
  return {
    page: async (after) => (after ? [] : [{ appId: s.appId, teamId: s.teamId }]),
    orphans: async () => [],
    platform: async () => s,
    placement: () => ({ account, region }),
    cloud: async () => ({ resources: [], runtime: { state: "absent" as const } }),
    storage: async () => [],
    catalog: async () => [],
    repository: async () => ({ state: "local" as const }),
  };
}

test("a1_inventory preserves direct Write, inherited Admin, lifecycle rows and variable references", async () => {
  const s: Source = {
    ...source(),
    creator: b,
    access: [
      [a, null, "write", "native", "2026-01-01"],
      [b, null, "admin", "native", "2026-01-01"],
    ],
    members: [
      [b, a, team],
      [a, b, team],
    ],
    delegates: [[a, b, team]],
    vars: ["a".repeat(64)],
    history: [
      { id: a, kind: "deploy", status: "succeeded" },
      { id: b, kind: "undeploy", status: "succeeded" },
    ],
  };
  Object.assign(s.history[0], { token: "DO_NOT_PRINT", snapshot: { secret: "DO_NOT_PRINT" } });
  const {
    snapshots: [snapshot],
  } = await collectAll(buildReader("dev", fixture(s)));
  const audit = snapshot.audit;
  assert.ok(!JSON.stringify(snapshot).includes("DO_NOT_PRINT"));
  assert.deepEqual(audit.access, s.access);
  assert.deepEqual(audit.members, s.members);
  assert.deepEqual(audit.delegates, s.delegates);
  assert.deepEqual(audit.vars, s.vars);
  assert.deepEqual(
    audit.history.map((h) => h.id),
    [a, b],
  );
  assert.deepEqual(
    audit.effective.find((r) => r.userId === a),
    { userId: a, direct: "write", inherited: "admin", delegated: true },
  );
  s.access[0][2] = "admin";
  assert.equal(audit.access[0][2], "write");
  const updated = await collect(buildReader("dev", fixture(s)), a);
  assert.equal(updated.audit.effective.find((r) => r.userId === a).delegated, false);
});
test("a1_inventory OSS failure preserves FC ownership on both sides; FC failure keeps storage evidence", async () => {
  const reader = buildReader("dev", {
    ...fixture(source()),
    page: async (after) => (after ? [] : [a, b].map((appId) => ({ appId, teamId: team }))),
    platform: async (appId) => ({ ...source(), appId }),
    storage: async (s) => {
      if (s.appId === a) throw Error("DO_NOT_PRINT");
      return [];
    },
    cloud: async () => ({
      resources: [{ account, region, kind: "function", id: "same-function" }],
      runtime: { state: "absent" },
    }),
  });
  const { snapshots } = await collectAll(reader);
  assert.deepEqual(
    snapshots.map((s) => classify(s).disposition),
    ["block", "block"],
  );
  assert.ok(snapshots.every((s) => s.conflicts.includes("ownership")));
  assert.deepEqual(snapshots[0].audit.failures, ["storage"]);
  const reversed = await collect(
    buildReader("dev", {
      ...fixture(source()),
      cloud: async () => {
        throw Error();
      },
      storage: async () => [entry],
    }),
    a,
  );
  assert.deepEqual(reversed.resources, [entry]);
  assert.deepEqual(reversed.audit.failures, ["compute"]);
});

test("a1_inventory only trusted SSH, HTTPS and aliases can verify hosted repo. Reads use GET on configured API only", async () => {
  const env = {
    GITEA_URL: "http://gitea:3000",
    GITEA_OWNER: "o",
    GITEA_TOKEN: "test-only",
    GITEA_PUBLIC_URL: "https://git.example.test",
    GITEA_SSH_PORT: "2222",
    APP_INVENTORY_FORGE_ALIASES: "ssh://mirror.test:2022/base,https://old.example.test:8443/git",
  };
  const repo = "org/tc-app-" + a;
  const calls: string[] = [];
  const request: typeof fetch = async (url, init) => {
    const method = init?.method ?? "GET";
    calls.push(method);
    assert.equal(method, "GET");
    assert.ok(String(url).startsWith(env.GITEA_URL + "/api/v1/repos/" + repo));
    return Response.json(
      String(url).includes("/branches/")
        ? { name: "main", commit: { id: "a".repeat(40) } }
        : { full_name: repo, default_branch: "main" },
    );
  };
  const lookup = (host: string) =>
    readRepository({ ...source(), hosted: true, remote: host + repo + ".git" }, env, request);
  for (const host of [
    "git@other.test:",
    "https://git.example.test.bad/",
    "ssh://git@git.example.test:3333/",
    "git@old.example.test:",
    "ssh://git@old.example.test:2222/",
    "ssh://git@old.example.test:8443/git/",
    "https://old.example.test/git/",
    "https://old.example.test:8443/",
    "https://mirror.test:2022/base/",
    "ssh://git@mirror.test:2022/",
    "ssh://git@mirror.test:22/base/",
  ]) {
    assert.equal((await lookup(host)).state, "unreadable");
  }
  assert.deepEqual(calls, []);
  for (const host of [
    "git@git.example.test:",
    "ssh://git@git.example.test:2222/",
    "https://git.example.test/",
    "ssh://git@mirror.test:2022/base/",
    "https://old.example.test:8443/git/",
  ]) {
    assert.equal((await lookup(host)).state, "verified");
  }
  assert.deepEqual(calls, Array(10).fill("GET"));
});
test("a1_inventory unavailable transport blocks while private, missing and empty repos remain distinct", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw Error("unexpected transport");
  });
  const s = { ...source(), remote: "https://github.com/org/project.git", hosted: false };
  for (const [code, reason, disposition] of [
    [403, "forbidden", "block"],
    [500, "server", "block"],
    [0, "timeout", "block"],
    [404, "not_found", "ready"],
    [200, "empty", "ready"],
  ] as const) {
    const reader = buildReader("dev", {
      ...fixture(s),
      repository: () =>
        readRepository(s, {}, async (_url, init) => {
          assert.deepEqual(init.headers, {});
          if (!code) throw new DOMException("DO_NOT_PRINT", "TimeoutError");
          return Response.json({ full_name: "org/project", empty: true }, { status: code });
        }),
    });
    const snapshot = await collect(reader, a);
    assert.equal(classify(snapshot).disposition, disposition);
    assert.equal(snapshot.audit.repository, reason);
    assert.equal(classify(snapshot).branch, null);
    assert.ok(!JSON.stringify(snapshot).includes("DO_NOT_PRINT"));
  }
});

test("a1_inventory T1 before T2 deployment and T3 draft stage the same receipt with a watermark", async () => {
  const t1 = "2026-10-01T10:00:00Z";
  const t2 = "2026-10-02T10:00:00Z";
  const t3 = "2026-10-03T10:00:00Z";
  const s: Source = {
    ...source(),
    status: "live",
    history: [{ id: b, kind: "deploy", status: "succeeded" }],
    priorAuth: "none",
    variables: t1,
    deployed: t2,
  };
  const reader = buildReader("dev", {
    ...fixture(s),
    cloud: async () => ({ resources: [], runtime: { state: "serving", id: b } }),
  });
  const calls = [];
  for (const updated of [t1, t3]) {
    s.variables = updated;
    s.revision = (updated === t1 ? "1" : "2").repeat(64);
    const snap = await collect(reader, a);
    await stage(snap, classify(snap), async (_name, { p_plan: plan }) => {
      calls.push([
        plan.historical.id,
        plan.historical.config.variablesRevision,
        plan.current.variablesRevision,
        plan.warnings.includes("variables_changed"),
      ]);
      return { data: team, error: null };
    });
  }
  assert.deepEqual(calls, [
    [b, t1, t1, false],
    [b, t2, t3, true],
  ]);
});

test("a1_inventory missing app_links row aborts the census before resource reads", async () => {
  await assert.rejects(
    collectAll({
      page: async () => [],
      count: async () => 1,
      read: async () => {
        throw Error("unexpected");
      },
      orphans: async () => [],
    }),
    /inventory_link_count_mismatch/,
  );
});

test("a1_inventory real reader pages app_links and counts all apps without reading legacy ownership", async (t) => {
  const url = "https://inventory.example.test";
  for (const [name, value] of Object.entries({
    SUPABASE_URL: url,
    SUPABASE_SERVICE_ROLE_KEY: "test-only",
    APP_INVENTORY_PINS: JSON.stringify({ dev: { platform: url, profiles: { default: {} } } }),
  })) {
    const old = process.env[name];
    t.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
    process.env[name] = value;
  }
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init);
    const target = new URL(request.url);
    reads.push(request.method + " " + target.pathname);
    if (request.method === "HEAD") return new Response(null, { headers: { "content-range": "0-0/1" } });
    assert.equal(target.searchParams.get("select"), "teamId:team_id,appId:app_id");
    assert.equal(target.searchParams.get("order"), "team_id.asc,app_id.asc");
    assert.equal(
      target.searchParams.get("or"),
      "(team_id.gt." + team + ",and(team_id.eq." + team + ",app_id.gt." + a + "))",
    );
    return Response.json([]);
  });
  const reader = buildReader("dev");
  assert.deepEqual(await reader.page({ teamId: team, appId: a }), []);
  assert.equal(await reader.count(), 1);
  assert.deepEqual(reads, ["GET /rest/v1/app_links", "HEAD /rest/v1/apps"]);
});

test("A1 adopts only observed legacy live Functions without inventing a Git or attempt link", async () => {
  const s: Source = {
    ...source(), functionNamingMode: "legacy", status: "live", fcFunctionName: "example",
    endpoint: "https://origin.example.test", git: "f".repeat(40),
    history: [{ id: b, kind: "deploy", status: "succeeded" }],
  };
  const fn = {
    functionArn: "acs:fc:" + region + ":" + account + ":functions/example",
    functionName: "example", functionId: "fn1", environmentVariables: { TEAMCLU_APP_ID: a },
    codeChecksum: "123", state: null as string | null, lastUpdateStatus: null as string | null,
    customContainerConfig: undefined as { resolvedImageUri: string } | undefined,
  };
  const trigger = { triggerName: "http", triggerId: "http1", triggerType: "http",
    httpTrigger: { urlInternet: s.endpoint }, status: "Enable" };
  const client = {
    getFunction: async () => ({ body: fn }), getTrigger: async () => ({ body: trigger }),
  } as unknown as Parameters<typeof readCompute>[3];
  const history: Record<string, NonNullable<Source["receipts"]>[number]> = {};
  const reader = buildReader("dev", {
    platform: async () => s, placement: () => ({ account, region, history }),
    storage: async () => [], catalog: async () => [], repository: async () => ({ state: "local" }),
    cloud: (row, p, receipt) => readCompute(row, p, receipt, client),
  });
  const read = () => collect(reader, a);
  const zip = await read();
  assert.equal(classify(zip).disposition, "ready");
  assert.match(zip.historical.id, /^legacy-adoption:[0-9a-f]{64}$/);
  assert.equal(zip.historical.revision, null);
  assert.equal(zip.latestAttempt, null);
  assert.deepEqual((await read()).runtime, zip.runtime);
  await stage(zip, classify(zip), async (_, { p_plan: plan }) => {
    assert.equal(plan.servingId, zip.historical.id);
    assert.equal(plan.attemptId, null);
    assert.equal(plan.historical.recovery, "retained_instance");
    assert.equal(plan.historical.revision, null);
    assert.equal(plan.resources.find(r => r.kind === "function").version, "123");
    return { data: b, error: null };
  });
  s.history = [];
  s.priorAuth = "platform";
  s.deployed = "2026-12-01T00:00:00Z";
  s.variables = "2026-12-02T00:00:00Z";
  assert.deepEqual((await read()).historical.config, { auth: "platform", variablesRevision: s.deployed });
  s.history = [{ id: b, kind: "deploy", status: "succeeded" }];
  fn.codeChecksum = "456";
  assert.notEqual((await read()).historical.id, zip.historical.id);
  const blocked = async () => assert.notEqual(classify(await read()).disposition, "ready");
  fn.state = "Failed";
  await blocked();
  fn.state = null;
  fn.lastUpdateStatus = "InProgress";
  await blocked();
  fn.lastUpdateStatus = null;
  trigger.status = "Disable";
  await blocked();
  trigger.status = "Enable";
  fn.environmentVariables.TEAMCLU_APP_ID = b;
  await blocked();
  fn.environmentVariables.TEAMCLU_APP_ID = a;
  s.status = "deploy_error";
  await blocked();
  s.status = "live";
  s.receipts = [{ operation: b, attempt: a, revision: s.git, functionId: "fn1", artifact: "123", kind: "fc-zip-checksum" }];
  await blocked();
  fn.codeChecksum = "123";
  assert.equal(classify(await read()).servingId, a);
  history[a] = { ...s.receipts[0] };
  s.receipts[0].markerHash = "9".repeat(64);
  await blocked();
  delete s.receipts[0].markerHash;
  s.receipts[0].revision = "a".repeat(40);
  await blocked();
  delete history[a];
  s.receipts = [];
  s.runtime = "container";
  await blocked();
  fn.customContainerConfig = { resolvedImageUri: "repo@sha256:" + "a".repeat(64) };
  await blocked();
  fn.state = "Active";
  fn.lastUpdateStatus = "Successful";
  assert.equal(classify(await read()).disposition, "ready");
  s.functionNamingMode = "environment_code";
  s.environmentCode = "e-0123456789ab";
  s.fcFunctionName = fn.functionName = s.environmentCode;
  fn.functionArn = "acs:fc:" + region + ":" + account + ":functions/" + s.environmentCode;
  await blocked();
});

test("A1 only accepts a denied FC lookup after an exact empty list in the pinned group", async () => {
  const s = { ...source(), fcFunctionName: "example" };
  const group = "rg-example";
  const denied = { statusCode: 403, code: "AccessDenied" };
  const calls: unknown[] = [];
  let body: Record<string, unknown> = { functions: [] };
  let failure = denied;
  const client = {
    getFunction: async () => { throw failure; },
    listFunctions: async ({ resourceGroupId, functionName, limit }) => {
      calls.push({ resourceGroupId, functionName, limit });
      return { body };
    },
  } as unknown as Parameters<typeof readCompute>[3];
  const pin = { account, region, fcResourceGroupId: group };
  await assert.rejects(readCompute(s, { account, region }, undefined, client));
  await assert.rejects(readCompute(s, { ...pin, fcResourceGroupId: " " }, undefined, client));
  await assert.rejects(readCompute(s, pin, {
    revision: null, attempt: b, artifact: "123", functionId: "function-1", kind: "fc-zip-checksum",
  }, client));
  await assert.rejects(readCompute({ ...s, status: "live" }, pin, undefined, client));
  await assert.rejects(readCompute({ ...s, endpoint: "https://example.test" }, pin, undefined, client));
  failure = { statusCode: 403, code: "Forbidden" };
  await assert.rejects(readCompute(s, pin, undefined, client));
  assert.equal(calls.length, 0);
  failure = denied;
  assert.deepEqual(await readCompute(s, pin, undefined, client), { runtime: { state: "absent" }, resources: [] });
  assert.deepEqual(calls, [{ resourceGroupId: group, functionName: "example", limit: 1 }]);
  for (body of [{}, { functions: [], nextToken: "more" }, { functions: [{ functionName: "example" }] },
    { functions: [{ functionName: "other" }] }]) {
    await assert.rejects(readCompute(s, pin, undefined, client));
  }
  await assert.rejects(readCompute(s, pin, undefined, {
    ...client, listFunctions: async () => { throw Error("list denied"); },
  }), /list denied/);
});
