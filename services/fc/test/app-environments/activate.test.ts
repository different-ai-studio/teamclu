import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { options, run, type Services } from "../../src/lib/app-environments/cli.js";
import { CutoverBusy, type Cutover } from "../../src/lib/app-environments/activate.js";
import type { Target } from "../../src/lib/app-environments/audit.js";

const [a, b, x, y] = [1, 2, 3, 4].map((n) => "00000000-0000-0000-00a1-00000000000" + n);
const hash = "a".repeat(64),
  result = "b".repeat(64),
  platform = "https://fixture.invalid";
const now = () => new Date().toISOString();
async function setup(t: TestContext, deployment: "dev" | "prod" = "dev") {
  const root = await mkdtemp(join(tmpdir(), "a1-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const out = join(root, "out"),
    checkpointDir = join(root, "private");
  for (const d of [out, checkpointDir]) await mkdir(d, { mode: 0o700 });
  const pin = {
    platform,
    checkpointDir,
    commit: "a".repeat(40),
    buildDigest: hash,
    profiles: { default: {} },
  };
  const env: NodeJS.ProcessEnv = {
    SUPABASE_URL: platform,
    APP_ENVIRONMENT_AUDIT_KEY: hash,
    APP_INVENTORY_PINS: JSON.stringify({ [deployment]: pin }),
  };
  const current = { auth: "none" as const, variablesRevision: null, credentialRefs: [] };
  const ids = [a, b],
    db = new Map<string, Cutover>(),
    calls: string[] = [],
    frozen: string[] = [];
  const targets = new Map<string, Target>(
    ids.map((appId) => {
      const initialId = appId === a ? x : y;
      return [
        appId,
        {
          appId,
          initialId,
          count: 1,
          defaultId: initialId,
          workId: initialId,
          multi: false,
          mode: "legacy",
          phase: "shadow",
          cutover: 0,
          revision: hash,
          code: "e-00000000000" + (appId === a ? "1" : "2"),
          lifecycle: "active",
          branch: null,
          generation: 0,
          bindingRevision: 0,
          current,
          deployed: null,
          historicalId: null,
          recovery: null,
          servingId: null,
          attemptId: null,
          configValid: true,
          bindings: [],
          deployments: [],
          targetRevision: hash,
        },
      ];
    }),
  );
  const state = {
    runId: "batch",
    lost: false,
    linked: false,
    source: hash,
    api: hash,
  };
  async function review() {
    return JSON.parse(await readFile(join(out, state.runId + "-verify.json"), "utf8")).approvalId;
  }
  const probes: string[] = [];
  const snapshot = (appId: string): Awaited<ReturnType<Services["read"]>> => ({
    appId,
    ...(targets.get(appId)?.mode === "environment_code"
      ? { native: { initialId: y, code: targets.get(appId).code } }
      : {}),
    orgId: x,
    teamId: y,
    deployment,
    sourceRevision: state.source,
    profile: null,
    status: null,
    provision: "ready",
    resources: [],
    operations: [],
    conflicts: [],
    historical: null,
    runtime: { state: "absent" },
    latestAttempt: null,
    current,
    repository: { state: "empty" },
    grants: [],
    audit: {
      creator: null,
      access: [],
      members: [],
      delegates: [],
      vars: [],
      history: [],
      effective: [],
      repository: "empty",
      failures: [],
    },
  });
  const services: Services = {
    inventory: async () => {
      probes.push("inventory");
      return { snapshots: ids.map(snapshot), orphans: [] };
    },
    read: async (id) => {
      probes.push("read-" + id);
      return snapshot(id);
    },
    gateways: async (evidence) => {
      probes.push("gateways-" + evidence.length);
    },
    target: async (id) => structuredClone(targets.get(id)),
    api: async (appId) => ({
      appId,
      appIds: state.linked ? [a, b] : [appId],
      state: "ready",
      revision: state.api,
      gateways: [],
      edges: [],
      staged: true,
    }),
    stage: async () => assert.fail(),
    stageEdges: async () => assert.fail(),
    cutover: async (id) => structuredClone(db.get(id) ?? null),
    freeze: async (c) => {
      frozen.push(c.appId);
      db.get(c.appId).frozen = true;
    },
    activate: async (req) => {
      const { appId } = req;
      probes.push("switch-" + appId);
      calls.push(appId);
      assert.equal(req.generation, 0);
      assert.equal(req.targetRevision, hash);
      assert.ok(!db.has(appId));
      db.set(appId, {
        ...req,
        phase: "active",
        generation: 1,
        resultRevision: result,
        changedAt: now(),
        frozen: false,
      });
      Object.assign(targets.get(appId), {
        phase: "active",
        generation: 1,
        cutover: 1,
        targetRevision: result,
      });

      if (state.lost) throw Error("sentinel");
      return 1;
    },
  };
  const invoke = (cmd: string, apply = true, signal?: AbortSignal) =>
    run(
      [cmd, "--deployment", deployment, "--run-id", state.runId, "--out", out, ...(apply ? ["--apply"] : [])],
      services,
      env,
      signal,
    );
  async function prepare() {
    assert.equal(await invoke("inventory", false), 0);
    assert.equal(await invoke("shadow"), 0);
    assert.equal(await invoke("verify", false), 0);
  }
  return {
    out,
    probes,
    checkpointDir,
    prepare,
    invoke,
    services,
    targets,
    state,
    calls,
    db,
    frozen,
    env,
    review,
    ids,
  };
}
test("a1_activate T07 explicit apply, no target selection", () => {
  for (const cmd of ["activate", "resume"]) {
    const args = [cmd, "--deployment", "dev", "--run-id", "run", "--out", "/private"];
    assert.throws(() => options(args));
    assert.throws(() => options([...args, "--apply", "--app", a]));
    assert.equal(options([...args, "--apply"]).command, cmd);
  }
});
test("a1_activate T08 committed but reply lost, direct readback, never replay", async (t) => {
  const f = await setup(t);
  await f.prepare();
  f.state.lost = true;
  assert.equal(await f.invoke("activate"), 0);
  assert.equal(await f.invoke("resume"), 0);
  assert.equal(await f.invoke("resume"), 0);
  assert.deepEqual(f.calls, [a, b]);
  assert.equal(await f.invoke("verify", false), 0);
  assert.ok(!(await readFile(join(f.out, "batch-resume.json"), "utf8")).includes("sentinel"));
});
test("a1_activate T09 Prod requires explicit approval for this successful verification", async (t) => {
  const f = await setup(t, "prod");
  await f.prepare();
  const id = await f.review();
  assert.match(id, /^[a-f0-9]{64}$/);
  for (const invalid of [undefined, "true", hash]) {
    f.env.APP_ENVIRONMENT_APPROVED_VERIFY = invalid;
    assert.equal(await f.invoke("activate"), 1);
    assert.equal(await f.invoke("resume"), 1);
  }
  f.env.APP_ENVIRONMENT_APPROVED_VERIFY = id;
  assert.equal(await f.invoke("verify", false), 0);
  assert.notEqual(await f.review(), id);
  assert.equal(await f.invoke("activate"), 1);
  assert.deepEqual(f.calls, []);
  f.env.APP_ENVIRONMENT_APPROVED_VERIFY = await f.review();
  assert.equal(await f.invoke("activate"), 0);
  assert.equal(await f.invoke("resume"), 0);
  assert.deepEqual(f.calls, [a, b]);
});

test("Prod approval cannot transfer to another run or survive failed verification", async (t) => {
  const f = await setup(t, "prod");
  await f.prepare();
  f.env.APP_ENVIRONMENT_APPROVED_VERIFY = await f.review();
  f.state.runId = "other";
  await f.prepare();
  assert.equal(await f.invoke("activate"), 1);
  f.env.APP_ENVIRONMENT_APPROVED_VERIFY = await f.review();
  const inventory = f.services.inventory;
  f.services.inventory = async () => {
    throw Error("offline");
  };
  assert.equal(await f.invoke("verify", false), 1);
  assert.equal(await f.review(), undefined);
  f.services.inventory = inventory;
  assert.equal(await f.invoke("activate"), 1);
  assert.notEqual(await f.invoke("resume"), 0);
  assert.deepEqual(f.calls, []);
});

test("Prod rejects expired and future verification checkpoints", async (t) => {
  const f = await setup(t, "prod");
  await f.prepare();
  f.env.APP_ENVIRONMENT_APPROVED_VERIFY = await f.review();
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now + 86400001);
  assert.equal(await f.invoke("activate"), 1);
  clock.mock.mockImplementation(() => now - 60000);
  assert.equal(await f.invoke("resume"), 1);
  assert.deepEqual(f.calls, []);
});

test("Prod rechecks approval before each cutover", async (t) => {
  const f = await setup(t, "prod");
  await f.prepare();
  const id = await f.review();
  f.env.APP_ENVIRONMENT_APPROVED_VERIFY = id;
  const rpc = f.services.activate;
  f.services.activate = async (req) => {
    const generation = await rpc(req);
    delete f.env.APP_ENVIRONMENT_APPROVED_VERIFY;
    return generation;
  };
  assert.notEqual(await f.invoke("activate"), 0);
  assert.deepEqual(f.calls, [a]);
  assert.equal(await f.invoke("resume"), 1);
  f.services.activate = rpc;
  f.env.APP_ENVIRONMENT_APPROVED_VERIFY = id;
  assert.equal(await f.invoke("resume"), 0);
  assert.deepEqual(f.calls, [a, b]);
});

test("a1_activate T10 post-switch source drift freezes only affected writer and stops", async (t) => {
  const f = await setup(t);
  await f.prepare();
  const read = f.services.read;
  f.services.read = async (id) => ({ ...(await read(id)), sourceRevision: f.db.has(id) ? result : hash });
  assert.equal(await f.invoke("activate"), 1);
  assert.deepEqual(f.frozen, [a]);
  assert.deepEqual(f.calls, [a]);
  f.services.read = read;
  assert.equal(await f.invoke("resume"), 1);
  assert.deepEqual(f.calls, [a]);
});
test("a1_activate full preflight and receipt binding", async (t) => {
  const f = await setup(t);
  await f.prepare();
  f.ids.pop();
  assert.equal(await f.invoke("activate"), 1);
  f.ids.push(b);
  f.targets.get(b).targetRevision = result;
  assert.equal(await f.invoke("activate"), 1);
  f.targets.get(b).targetRevision = hash;
  f.state.api = result;
  assert.equal(await f.invoke("activate"), 1);
  f.state.api = hash;
  f.state.source = result;
  assert.equal(await f.invoke("activate"), 1);
  f.state.source = hash;
  assert.deepEqual(f.calls, []);
  const controller = new AbortController();
  const rpc = f.services.activate;
  f.services.activate = async (req) => {
    const n = await rpc(req);
    controller.abort();
    return n;
  };
  assert.equal(await f.invoke("activate", true, controller.signal), 2);
  f.db.get(a).runId = "other";
  assert.equal(await f.invoke("resume"), 1);
  assert.deepEqual(f.calls, [a]);
  assert.deepEqual(f.frozen, []);
});
test("a1_activate native creation counted without replay", async (t) => {
  const f = await setup(t);
  Object.assign(f.targets.get(b), { mode: "environment_code", phase: "active", revision: "creation-v1" });
  await f.prepare();
  assert.equal(await f.invoke("activate"), 0);
  assert.deepEqual(f.calls, [a]);
  f.targets.get(b).revision = hash;
  assert.notEqual(await f.invoke("verify", false), 0);
});
test("a1_activate interrupted worker reads back commit then resume, later census can retain prior writers", async (t) => {
  const f = await setup(t);
  await f.prepare();
  const controller = new AbortController();
  const rpc = f.services.activate;
  f.services.activate = async (req) => {
    const generation = await rpc(req);
    controller.abort();
    return generation;
  };
  assert.equal(await f.invoke("activate", true, controller.signal), 2);
  assert.deepEqual(f.calls, [a]);
  assert.equal(await f.invoke("resume"), 0);
  f.state.runId = "second-census";
  await f.prepare();
  assert.equal(await f.invoke("activate"), 0);
  assert.deepEqual(f.calls, [a, b]);
});
test("a1_activate concurrent winner belongs to another run, no automatic retry or freeze", async (t) => {
  const f = await setup(t);
  await f.prepare();
  const rpc = f.services.activate;
  f.services.activate = async (req) => {
    await rpc({ ...req, runId: "competitor" });
    throw Error();
  };
  assert.equal(await f.invoke("activate"), 1);
  assert.equal(await f.invoke("resume"), 1);
  assert.deepEqual(f.calls, [a]);
  assert.deepEqual(f.frozen, []);
});
test("a1_activate newer deployment, changed endpoint or generation after commit freezes without revert", async (t) => {
  for (const change of [{ targetRevision: hash }, { generation: 2 }, { initialId: y }, { defaultId: y }]) {
    const f = await setup(t);
    await f.prepare();
    const rpc = f.services.activate;
    f.services.activate = async (req) => {
      await rpc(req);
      Object.assign(f.targets.get(a), change);
      throw Error();
    };
    assert.equal(await f.invoke("activate"), 1);
    assert.deepEqual(f.calls, [a]);
    assert.deepEqual(f.frozen, [a]);
  }
});
test("a1_activate post-commit new arrival blocks the batch but retains a verified safe writer", async (t) => {
  const f = await setup(t);
  await f.prepare();
  const rpc = f.services.activate;
  f.services.activate = async (req) => {
    const result = await rpc(req);
    f.ids.push(x);
    return result;
  };
  assert.equal(await f.invoke("activate"), 1);
  assert.deepEqual(f.calls, [a, b]);
  assert.deepEqual(f.frozen, []);
  const report = JSON.parse(await readFile(join(f.out, "batch-activate.json"), "utf8"));
  assert.equal(report.totals.PASS_WITH_WARNINGS, 2);
  assert.equal(report.totals.FAILED, 1);
});
test("a1_activate crash before checked marker, invalidated verify cannot authorize a second writer", async (t) => {
  const f = await setup(t);
  await f.prepare();
  f.state.lost = true;
  const read = f.services.cutover;
  f.services.cutover = async (id) => {
    if (f.db.size) throw Error();
    return read(id);
  };
  assert.equal(await f.invoke("activate"), 1);
  assert.notEqual(await f.invoke("verify", false), 0);
  f.services.cutover = read;
  assert.equal(await f.invoke("resume"), 2);
  assert.deepEqual(f.calls, [a]);
  assert.equal(await f.invoke("verify", false), 0);
  assert.equal(await f.invoke("resume"), 0);
  assert.deepEqual(f.calls, [a, b]);
  assert.deepEqual(f.frozen, []);
});
for (const linked of [true, false]) {
  test("a1_activate two full censuses and gateway checks with scoped reads, linked=" + linked, async (t) => {
    const f = await setup(t);
    f.state.linked = linked;
    await f.prepare();
    f.probes.length = 0;
    t.mock.method(Date, "now", () => Date.parse("2099-01-01T00:00:00.000Z"));
    assert.equal(await f.invoke("activate"), 0);
    const census = ["inventory", "gateways-2"];
    const steps = [a, b].flatMap((id) => {
      const ids = (linked ? [a, b] : [id]).map((member) => "read-" + member);
      return [...ids, "switch-" + id, ...ids];
    });
    assert.deepEqual(f.probes, [...census, ...steps, ...census]);
  });
}
for (const post of [false, true]) {
  test("a1_activate component membership drift around SQL, post=" + post, async (t) => {
    const f = await setup(t);
    f.state.linked = true;
    await f.prepare();
    const read = f.services.read;
    f.services.read = async (id) => {
      if (id === b && !!f.db.size === post) f.state.linked = false;
      return read(id);
    };
    assert.equal(await f.invoke("activate"), 1);
    assert.deepEqual(f.calls, post ? [a] : []);
    assert.deepEqual(f.frozen, post ? [a] : []);
  });
  test("a1_activate gateway failure, post=" + post, async (t) => {
    const f = await setup(t);
    await f.prepare();
    f.services.gateways = async () => {
      if (!!f.db.size === post) throw Error();
    };
    assert.equal(await f.invoke("activate"), 1);
    assert.deepEqual(f.calls, post ? [a, b] : []);
  });
}
test("a1_activate final census catches later drift in a checked writer", async (t) => {
  const f = await setup(t);
  await f.prepare();
  const rpc = f.services.activate;
  f.services.activate = async (req) => {
    const n = await rpc(req);
    if (req.appId === b) f.targets.get(a).defaultId = y;
    return n;
  };
  assert.equal(await f.invoke("activate"), 1);
  assert.deepEqual(f.calls, [a, b]);
  assert.deepEqual(f.frozen, [a]);
});
test("a1_activate verify tampering before the next switch blocks SQL", async (t) => {
  const f = await setup(t);
  await f.prepare();
  const read = f.services.read;
  f.services.read = async (id) => {
    if (id === b) await writeFile(join(f.checkpointDir, "batch.verify.json"), "{}");
    return read(id);
  };
  assert.equal(await f.invoke("activate"), 1);
  assert.deepEqual(f.calls, [a]);
  assert.deepEqual(f.frozen, []);
});
test("a1_activate final orphan drift blocks completion without freezing safe writers", async (t) => {
  const f = await setup(t);
  await f.prepare();
  const inventory = f.services.inventory;
  f.services.inventory = async () => {
    const data = await inventory();
    if (f.db.size)
      data.orphans.push({
        account: "owner",
        region: "region",
        bucket: "bucket",
        prefix: "prefix",
        versions: 1,
        deletes: 0,
      });
    return data;
  };
  assert.equal(await f.invoke("activate"), 1);
  assert.deepEqual(f.calls, [a, b]);
  assert.deepEqual(f.frozen, []);
});
test("a1_activate duplicate ownership discovered by full final scan freezes the affected writer", async (t) => {
  const f = await setup(t);
  await f.prepare();
  const inventory = f.services.inventory;
  f.services.inventory = async () => {
    const data = await inventory();
    if (f.db.size) data.snapshots[1].conflicts = ["ownership"];
    return data;
  };
  assert.equal(await f.invoke("activate"), 1);
  assert.deepEqual(f.calls, [a, b]);
  assert.deepEqual(f.frozen, [b]);
});
test("a1_activate resume inspects a lost commit before unavailable Kong blocks the next writer", async (t) => {
  const f = await setup(t);
  await f.prepare();
  const read = f.services.cutover;
  const gateways = f.services.gateways;
  f.state.lost = true;
  f.services.cutover = async (id) => {
    if (f.db.size) throw Error();
    return read(id);
  };
  assert.equal(await f.invoke("activate"), 1);
  f.services.cutover = read;
  const api = f.services.api;
  const reads: string[] = [];
  f.services.api = async (id) => {
    reads.push(id);
    return api(id);
  };
  f.services.gateways = async () => {
    throw Error("sentinel");
  };
  assert.equal(await f.invoke("resume"), 1);
  assert.deepEqual(reads, [a, b]);
  assert.deepEqual(f.calls, [a]);
  assert.deepEqual(f.frozen, []);
  const report = JSON.parse(await readFile(join(f.out, "batch-resume.json"), "utf8"));
  assert.equal(report.totals.FAILED, 2);
  assert.deepEqual(report.rows[0].reasonCodes, ["gateway_unverified"]);
  f.services.gateways = gateways;
  assert.equal(await f.invoke("resume"), 0);
  assert.deepEqual(f.calls, [a, b]);
});
test("a1_activate busy SQL leaves the row pending until an explicit resume", async (t) => {
  const f = await setup(t);
  await f.prepare();
  const rpc = f.services.activate;
  f.services.activate = async () => {
    throw new CutoverBusy();
  };
  assert.equal(await f.invoke("activate"), 2);
  assert.deepEqual(f.frozen, []);
  f.services.activate = rpc;
  assert.equal(await f.invoke("resume"), 0);
  assert.deepEqual(f.calls, [a, b]);
});
test("a1_activate resume rejects changed durable cutover identity after a successful check", async (t) => {
  const f = await setup(t);
  await f.prepare();
  assert.equal(await f.invoke("activate"), 0);
  f.db.get(a).changedAt = "2020-01-01T00:00:00.000Z";
  assert.equal(await f.invoke("resume"), 1);
  assert.deepEqual(f.frozen, [a]);
  assert.deepEqual(f.calls, [a, b]);
});
for (const [writer, linked] of [
  [a, true],
  [b, true],
  [a, false],
] as const) {
  test(
    "a1_activate resume protects an unchecked writer across physical drift, writer=" +
      writer +
      " linked=" +
      linked,
    async (t) => {
      const f = await setup(t);
      f.state.linked = linked;
      await f.prepare();
      const read = f.services.cutover;
      f.state.lost = true;
      f.services.cutover = async (id) => {
        if (f.db.has(writer)) throw Error("disconnected after commit");
        return read(id);
      };
      assert.equal(await f.invoke("activate"), 1);
      assert.deepEqual(f.frozen, []);
      f.services.cutover = read;
      const inventory = f.services.inventory;
      f.services.inventory = async () => {
        const data = await inventory();
        data.snapshots.find((s) => s.appId !== writer).runtime = { state: "unknown" };
        return data;
      };
      assert.equal(await f.invoke("resume"), 1);
      assert.deepEqual(f.calls, writer === a ? [a] : [a, b]);
      assert.deepEqual(f.frozen, linked ? [writer] : []);
    },
  );
}
