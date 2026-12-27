import test from "node:test";
import assert from "node:assert/strict";
import { classify, type Snapshot } from "../../src/lib/app-environments/classify.js";
import { collect, collectAll } from "../../src/lib/app-environments/inventory.js";
import { buildReader, type Source } from "../../src/lib/app-environments/evidence.js";
import { listVersions, readCompute, placement } from "../../src/lib/app-environments/cloud-evidence.js";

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
    writeCalls: [],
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
  assert.deepEqual(reader.writeCalls, []);
  await assert.rejects(collect(null, a));
  await assert.rejects(collect({ read: async () => fake(b) }, a));
});
test("a1_inventory T05 default pin rejects another account or region, no fallback", async () => {
  for (const change of [{ account: "9999999999999999" }, { region: "cn-beijing" }]) {
    const reader = buildReader("dev", {
      platform: async () => source(),
      placement: () => ({ account, region }),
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
