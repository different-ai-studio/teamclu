import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { options, run, type Services } from "../../src/lib/app-environments/cli.js";
import type { Cutover } from "../../src/lib/app-environments/activate.js";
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
    checkpointDir = join(root, "private"),
    operationsReadback = join(root, "ops"),
    devAcceptance = join(root, "qa");
  for (const d of [out, checkpointDir]) await mkdir(d, { mode: 0o700 });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pin = {
    platform,
    checkpointDir,
    operationsReadback,
    apiReadback: join(root, "api"),
    commit: "a".repeat(40),
    buildDigest: hash,
    profiles: { default: {} },
    devAcceptance,
    devPlatform: "https://dev.invalid",
    qaPublicKey: publicKey.export({ format: "pem", type: "spki" }),
  };
  const env = {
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
    refresh: true,
    mutation: false,
    native: false,
    source: hash,
    api: hash,
  };
  const startedAt = now();
  let observedAt = startedAt;
  async function refresh() {
    await delay(3);
    observedAt = now();
    const records = ids.map((appId) => ({
      appId,
      observedAt,
      entry: hash,
      access: hash,
      tasks: hash,
      mutations: state.mutation && appId === a ? 1 : 0,
      ...(state.native && appId === b
        ? {
            native: {
              initialId: y,
              code: targets.get(b).code,
              sourceRevision: hash,
              targetRevision: hash,
              businessOperation: hash,
            },
          }
        : {}),
    }));
    await writeFile(
      operationsReadback,
      JSON.stringify({ deployment, platform, runId: state.runId, startedAt, records }),
      { mode: 0o600 },
    );
  }
  async function qa(patch = {}, tamper = false) {
    const body = {
      verdict: "PASS",
      deployment: "dev",
      platform: pin.devPlatform,
      runId: "dev-pass",
      commit: pin.commit,
      buildDigest: hash,
      prodPlatform: platform,
      prodRunId: state.runId,
      issuedAt: now(),
      inventoryDigest: hash,
      total: 2,
      passed: 2,
      tests: Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => ["T" + String(i + 1).padStart(2, "0"), hash]),
      ),
      ...patch,
    };
    const signature = sign(null, Buffer.from(JSON.stringify(body)), privateKey).toString("base64");
    await writeFile(devAcceptance, JSON.stringify({ body, signature: tamper ? "bad" : signature }), {
      mode: 0o600,
    });
  }
  const services: Services = {
    inventory: async () => {
      if (db.size && state.refresh) await refresh();
      return {
        snapshots: ids.map((appId) => ({
          appId,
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
        })),
        orphans: [],
      };
    },
    target: async (id) => structuredClone(targets.get(id)),
    api: async (appId) => ({
      appId,
      appIds: [appId],
      state: "ready",
      revision: state.api,
      gateways: [],
      edges: [],
      staged: true,
      observedAt,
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
    await refresh();
    assert.equal(await invoke("inventory", false), 0);
    assert.equal(await invoke("shadow"), 0);
    await refresh();
    assert.equal(await invoke("verify", false), 0);
  }
  return {
    out,
    operationsReadback,
    prepare,
    invoke,
    services,
    targets,
    state,
    calls,
    db,
    frozen,
    refresh,
    qa,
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
test("a1_activate T08 committed but reply lost, fresh independent observations required, never replay", async (t) => {
  const f = await setup(t);
  await f.prepare();
  f.state.lost = true;
  f.state.refresh = false;
  assert.equal(await f.invoke("activate"), 2);
  assert.deepEqual(f.calls, [a]);
  assert.equal(await f.invoke("resume"), 2);
  f.state.lost = false;
  f.state.refresh = true;
  await f.refresh();
  assert.equal(await f.invoke("resume"), 0);
  assert.equal(await f.invoke("resume"), 0);
  assert.deepEqual(f.calls, [a, b]);
  assert.equal(await f.invoke("verify", false), 0);
  assert.ok(!(await readFile(join(f.out, "batch-resume.json"), "utf8")).includes("sentinel"));
});
test("a1_activate T09 prod requires independent QA and all ten cases bound to this release", async (t) => {
  const f = await setup(t, "prod");
  await f.prepare();
  assert.equal(await f.invoke("activate"), 1);
  for (const patch of [
    { verdict: "FAIL" },
    { tests: {} },
    { buildDigest: result },
    { prodRunId: "other" },
    { passed: 1 },
    { deployment: "prod" },
    { issuedAt: "2000-01-01T00:00:00.000Z" },
  ]) {
    await f.qa(patch);
    assert.equal(await f.invoke("activate"), 1);
  }
  await f.qa({}, true);
  assert.equal(await f.invoke("activate"), 1);
  assert.deepEqual(f.calls, []);
  await f.qa();
  assert.equal(await f.invoke("activate"), 0);
});
test("a1_activate T10 post-switch side effect freezes only affected writer and stops", async (t) => {
  const f = await setup(t);
  await f.prepare();
  f.state.mutation = true;
  assert.equal(await f.invoke("activate"), 1);
  assert.deepEqual(f.frozen, [a]);
  assert.deepEqual(f.calls, [a]);
  f.state.mutation = false;
  await f.refresh();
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
  f.state.refresh = false;
  assert.equal(await f.invoke("activate"), 2);
  await f.refresh();
  f.db.get(a).runId = "other";
  assert.equal(await f.invoke("resume"), 1);
  assert.deepEqual(f.calls, [a]);
  assert.deepEqual(f.frozen, []);
});
test("a1_activate native creation needs independent proof, counted without replay", async (t) => {
  const f = await setup(t);
  Object.assign(f.targets.get(b), { mode: "environment_code", phase: "active", revision: "creation-v1" });
  await f.refresh();
  assert.notEqual(await f.invoke("inventory", false), 0);
  f.state.native = true;
  await f.prepare();
  assert.equal(await f.invoke("activate"), 0);
  assert.deepEqual(f.calls, [a]);
  f.state.native = false;
  await f.refresh();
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
test("a1_activate post-commit census drift cannot hide an unsafe writer", async (t) => {
  for (const duplicate of [false, true]) {
    const f = await setup(t);
    await f.prepare();
    const rpc = f.services.activate;
    f.services.activate = async (req) => {
      const result = await rpc(req);
      f.ids.push(duplicate ? a : x);
      f.state.mutation = !duplicate;
      return result;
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
  assert.deepEqual(f.calls, [a]);
  assert.deepEqual(f.frozen, []);
  const report = JSON.parse(await readFile(join(f.out, "batch-activate.json"), "utf8"));
  assert.equal(report.totals.PASS_WITH_WARNINGS, 1);
  assert.equal(report.totals.FAILED, 1);
});
test("a1_activate crash before durable observation boundary, invalidated verify cannot authorize a second writer", async (t) => {
  const f = await setup(t);
  await f.prepare();
  f.state.lost = true;
  f.state.refresh = false;
  const read = f.services.cutover;
  f.services.cutover = async (id) => {
    if (f.db.size) throw Error();
    return read(id);
  };
  assert.equal(await f.invoke("activate"), 1);
  f.services.cutover = read;
  assert.notEqual(await f.invoke("verify", false), 0);
  assert.equal(await f.invoke("resume"), 2);
  assert.deepEqual(f.calls, [a]);
  await f.refresh();
  assert.equal(await f.invoke("resume"), 2);
  assert.deepEqual(f.calls, [a]);
  assert.equal(await f.invoke("verify", false), 0);
  f.state.lost = false;
  f.state.refresh = true;
  assert.equal(await f.invoke("resume"), 0);
  assert.deepEqual(f.calls, [a, b]);
  assert.deepEqual(f.frozen, []);
});
for (const invalid of ["absent", "expired", "duplicate", "A contradiction"]) {
  test("a1_activate checked writer and second observation " + invalid, async (t) => {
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
    f.state.refresh = false;
    await f.refresh();
    const file = JSON.parse(await readFile(f.operationsReadback, "utf8"));
    if (invalid === "expired") file.records[1].observedAt = new Date(Date.now() - 301000).toISOString();
    else if (invalid === "duplicate") file.records.push(file.records[1]);
    else file.records.pop();
    if (invalid === "A contradiction") file.records[0].mutations = 1;
    await writeFile(f.operationsReadback, JSON.stringify(file));
    assert.equal(await f.invoke("resume"), invalid === "A contradiction" ? 1 : 2);
    assert.deepEqual(f.calls, [a]);
    assert.deepEqual(f.frozen, invalid === "A contradiction" ? [a] : []);
  });
}
test("a1_activate unverified writer with no own proof freezes on resume", async (t) => {
  const f = await setup(t);
  await f.prepare();
  f.state.refresh = false;
  assert.equal(await f.invoke("activate"), 2);
  await f.refresh();
  const file = JSON.parse(await readFile(f.operationsReadback, "utf8"));
  file.records.shift();
  await writeFile(f.operationsReadback, JSON.stringify(file));
  assert.equal(await f.invoke("resume"), 1);
  assert.deepEqual(f.calls, [a]);
  assert.deepEqual(f.frozen, [a]);
});
test("a1_activate checked writer freezes on known mutations before a failing API probe", async (t) => {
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
  f.state.mutation = true;
  let probes = 0;
  f.services.api = async () => {
    probes++;
    throw Error("unavailable");
  };
  assert.equal(await f.invoke("resume"), 1);
  assert.deepEqual(f.frozen, [a]);
  assert.deepEqual(f.calls, [a]);
  assert.equal(probes, 0);
});
