import { digest, digestPattern, fresh, reconcile, type Check, type Snapshot } from "./audit.js";
import type { auditRun, Options } from "./audit-run.js";
import type { Inventory, Receipt, Services } from "./cli.js";
import { uuid } from "./inventory.js";

export class CutoverBusy extends Error {}

type Store = Awaited<ReturnType<typeof auditRun>>;
type Request = Pick<
  Receipt,
  "appId" | "initialId" | "generation" | "sourceRevision" | "targetRevision" | "apiRevision"
> &
  Pick<Options, "deployment" | "runId">;
export type Cutover = Request & { phase: string; resultRevision: string; changedAt: string; frozen: boolean };
export type SwitchServices = {
  cutover(appId: string): Promise<Cutover | null>;
  activate(request: Request): Promise<number>;
  freeze(receipt: Cutover): Promise<void>;
};

function request(opts: Options, p: Receipt): Request {
  const { appId, initialId, generation, sourceRevision, targetRevision, apiRevision } = p;
  return {
    deployment: opts.deployment,
    runId: opts.runId,
    appId,
    initialId,
    generation,
    sourceRevision,
    targetRevision,
    apiRevision,
  };
}

function ensure(ok: unknown): asserts ok {
  if (!ok) throw Error("cutover_mismatch");
}

type Barrier = { receipt: string; after: number };
async function barrier(store: Store, c: Cutover, create: boolean) {
  const name = "committed-" + c.appId;
  let b: Barrier;
  try {
    b = await store.load<Barrier>(name, c.runId);
  } catch (e) {
    if (e.code !== "ENOENT" || !create) throw e;
    // changedAt is inside the SQL transaction. Start the post-commit
    // observation window only after reading its committed receipt.
    b = { receipt: digest(c), after: Date.now() };
    await store.save(name, b, true);
  }
  ensure(b.receipt === digest(c) && Number.isSafeInteger(b.after));
  return b.after;
}

// A fresh census can contain already migrated apps. Require the previous
// authenticated intent and successful readback, never adopt a competing run.
export async function activeEvidence(
  opts: Options,
  store: Store,
  row: Snapshot,
  c: Cutover,
  prior: boolean,
  create = false,
) {
  const t = row.target;
  ensure(
    c &&
      typeof c.runId === "string" &&
      c.frozen === false &&
      c.appId === row.appId &&
      c.deployment === opts.deployment &&
      (c.runId === opts.runId || prior) &&
      c.phase === "active" &&
      c.generation === 1 &&
      c.initialId === t.initialId &&
      c.sourceRevision === row.sourceRevision &&
      c.resultRevision === t.targetRevision &&
      c.resultRevision !== c.targetRevision &&
      t.phase === "active" &&
      t.generation === 1 &&
      row.api.state === "ready" &&
      row.api.revision === c.apiRevision &&
      Number.isFinite(Date.parse(c.changedAt)),
  );
  const p = await store.load<Receipt>("accepted-" + row.appId, c.runId);
  ensure(
    p.phase === "shadow" &&
      p.generation === 0 &&
      p.code === t.code &&
      p.appId === c.appId &&
      p.initialId === c.initialId &&
      p.sourceRevision === c.sourceRevision &&
      p.targetRevision === c.targetRevision &&
      p.apiRevision === c.apiRevision,
  );
  if (c.runId !== opts.runId) {
    const original = await store.load<Inventory>("inventory", c.runId);
    ensure(
      (await store.load<string>("checked-" + row.appId, c.runId)) === digest(c) &&
        reconcile(original.rows[row.appId].fields, row, c.initialId).status.startsWith("PASS"),
    );
  }
  const after = await barrier(store, c, create && c.runId === opts.runId);
  return (
    Math.min(Date.parse(row.api.observedAt), Date.parse(row.proof.observedAt)) >
    Math.max(after, Date.parse(c.changedAt), Date.parse(p.checkedAt))
  );
}

async function checked(store: Store, c: Cutover) {
  try {
    return (await store.load<string>("checked-" + c.appId)) === digest(c);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return false;
  }
}

export async function activate(
  opts: Options,
  store: Store,
  io: Services,
  signal?: AbortSignal,
): Promise<number> {
  const checks = new Map<string, Check>();
  let current: string,
    orphanCount = 0;
  const pending = (appId: string): Check => ({
    appId,
    status: "UNPROCESSED",
    changedFields: [],
    reasonCodes: [],
  });
  const finish = async (code: number) => {
    await store.report([...checks.values()], code, orphanCount);
    return code;
  };
  let impacted: Cutover;
  async function fail() {
    let reason = "activation_error";
    if (impacted) {
      try {
        await io.freeze(impacted);
        const frozen = await io.cutover(impacted.appId);
        ensure(digest(frozen) === digest({ ...impacted, frozen: true }));
        reason = "writes_frozen";
      } catch {
        reason = "freeze_unconfirmed";
      }
      current = impacted.appId;
    }
    if (current) checks.set(current, { ...pending(current), status: "FAILED", reasonCodes: [reason] });
    return finish(1);
  }
  try {
    ensure(
      opts.apply &&
        (opts.command === "activate" || opts.command === "resume") &&
        io.activate &&
        io.cutover &&
        io.freeze,
    );
    await store.validatePaths();
    const original = await store.load<Inventory>("inventory");
    const ids = Object.keys(original.rows).sort();
    for (const id of ids) checks.set(id, pending(id));
    // A failed verify revokes all authority to switch. Resume may still
    // reconstruct a lost observation boundary against the shadow and the
    // accepted per-app intent, then require another successful verify.
    const recoveryOnly = opts.command === "resume" && (await store.verifyInvalidated());
    const approved = await store.load<Record<string, Receipt>>(recoveryOnly ? "shadow" : "verify");
    ensure(
      ids.length && ids.every((id) => uuid.test(id)) && digest(Object.keys(approved).sort()) === digest(ids),
    );
    await store.authorize();
    // One transition at most per full census. The next iteration immediately
    // probes the committed writer before considering another application.
    let switched: string;
    for (;;) {
      current = switched;
      for (const id of ids) checks.set(id, pending(id));
      const { snapshots, orphans } = await io.inventory();
      orphanCount = orphans.length;
      const byId = new Map(snapshots.map((s) => [s.appId, s]));
      for (const id of byId.keys()) if (!checks.has(id)) checks.set(id, pending(id));
      const orphanDrift = digest({ orphans }) !== original.orphans;
      const drift =
        byId.size !== snapshots.length || digest([...byId.keys()].sort()) !== digest(ids) || orphanDrift;
      if (drift) {
        for (const id of checks.keys()) {
          if (!original.rows[id] || snapshots.filter((s) => s.appId === id).length !== 1 || orphanDrift)
            checks.set(id, { ...pending(id), status: "FAILED", reasonCodes: ["inventory_drift"] });
        }
      }
      // Even if membership drift prevents further switches, a committed
      // writer must be reconciled first. Do not select one of several rows.
      let batch: Awaited<ReturnType<Store["observationBatch"]>>;
      let recovered = false;
      let next: Receipt;
      const observations: string[] = [];
      for (const id of switched ? [switched, ...ids.filter((i) => i !== switched)] : ids) {
        current = id;
        const s = byId.get(id),
          p = approved[id],
          base = original.rows[id];
        const c = await io.cutover(id);
        const owned =
          c?.deployment === opts.deployment &&
          c.runId === opts.runId &&
          c.appId === id &&
          c.initialId === p.initialId &&
          c.phase === "active" &&
          c.generation === 1 &&
          c.frozen === false;
        if ((drift || recoveryOnly) && !owned && !impacted) continue;
        // A writer awaiting its first successful probe is still at risk.
        // A checked writer is only implicated by its own contradictory evidence.
        const previouslyChecked = owned && (await checked(store, c));
        if (owned && !previouslyChecked) impacted = c;
        ensure(s && (!drift || snapshots.filter((item) => item.appId === id).length === 1));
        batch ??= await store.observationBatch([...byId.keys()], original.startedAt);
        const proof = batch.records.get(id);
        if (!proof) {
          if (impacted) return fail();
          checks.set(id, { ...pending(id), status: "BLOCKED", reasonCodes: ["refresh_observations"] });
          continue;
        }
        // A confirmed side effect is sufficient to stop this writer even
        // when subsequent platform or gateway probes would be unavailable.
        if (owned && proof.mutations > 0) {
          impacted = c;
          return fail();
        }
        const t = await io.target(id);
        const row: Snapshot = { ...s, target: t, proof, api: await io.api(id) };
        if (owned) impacted = c;
        const result = reconcile(base.fields, row, p.initialId);
        checks.set(id, result);
        ensure(
          result.status.startsWith("PASS") &&
            s.deployment === opts.deployment &&
            p.appId === id &&
            p.initialId === t.initialId &&
            p.code === t.code &&
            p.sourceRevision === s.sourceRevision &&
            base.sourceRevision === s.sourceRevision &&
            (!base.initialId || base.initialId === p.initialId) &&
            digestPattern.test(p.targetRevision) &&
            row.api.state === "ready" &&
            p.apiRevision === row.api.revision &&
            row.api.appIds.every((i) => byId.has(i)) &&
            row.proof.observedAt >= p.observedAt &&
            row.api.observedAt >= p.apiObservedAt,
        );
        observations.push(row.proof.observedAt, row.api.observedAt);
        if (t.phase === "shadow") {
          ensure(
            c === null &&
              switched !== id &&
              p.phase === "shadow" &&
              p.generation === 0 &&
              p.targetRevision === t.targetRevision,
          );
          next ??= p;
          checks.set(id, pending(id));
        } else if (t.mode === "environment_code") {
          ensure(
            c === null &&
              p.phase === "active" &&
              p.generation === t.generation &&
              p.targetRevision === t.targetRevision,
          );
        } else {
          ensure(
            c &&
              ((p.phase === "active" && p.generation === 1 && p.targetRevision === c.resultRevision) ||
                (p.phase === "shadow" &&
                  p.generation === 0 &&
                  p.targetRevision === c.targetRevision &&
                  c.runId === opts.runId)),
          );
          if (!(await activeEvidence(opts, store, row, c, base.active === true, true))) {
            if (drift) return fail();
            checks.set(id, { ...pending(id), status: "BLOCKED", reasonCodes: ["refresh_post_commit"] });
            return finish(2);
          }
          if (recoveryOnly) {
            recovered = true;
            checks.set(id, { ...pending(id), status: "BLOCKED", reasonCodes: ["refresh_verify"] });
          } else if (c.runId === opts.runId && !previouslyChecked)
            await store.save("checked-" + id, digest(c));
        }
        if (orphanDrift)
          checks.set(id, { ...pending(id), status: "FAILED", reasonCodes: ["inventory_drift"] });
        impacted = undefined;
      }
      if (drift) return finish(1);
      if (recoveryOnly) return finish(recovered ? 2 : 1);
      if (!batch?.complete) return finish(2);
      switched = undefined;
      if (signal?.aborted || !observations.every(fresh)) return finish(2);
      await store.authorize();
      ensure(digest(await store.load("verify")) === digest(approved));
      if (!next) return finish(0);
      current = next.appId;
      if (
        !ids.every(
          (id) =>
            approved[id].phase !== "shadow" ||
            checks.get(id).status !== "UNPROCESSED" ||
            [approved[id].checkedAt, approved[id].observedAt, approved[id].apiObservedAt].every(fresh),
        )
      ) {
        checks.set(current, { ...pending(current), status: "BLOCKED", reasonCodes: ["refresh_verify"] });
        return finish(2);
      }
      await store.save("accepted-" + current, next);
      if (signal?.aborted || !observations.every(fresh)) return finish(2);
      // CAS in SQL handles a racing worker. Never retry a transport error here.
      let reply: number,
        lost = false;
      try {
        reply = await io.activate(request(opts, next));
      } catch (error) {
        if (error instanceof CutoverBusy) {
          checks.set(current, { ...pending(current), status: "BLOCKED", reasonCodes: ["cutover_busy"] });
          return finish(2);
        }
        lost = true;
      }
      if (!lost)
        impacted = {
          ...request(opts, next),
          generation: 1,
          phase: "active",
          changedAt: "",
          resultRevision: "",
          frozen: false,
        };
      const c = await io.cutover(current);
      ensure(
        c &&
          c.appId === current &&
          c.initialId === next.initialId &&
          c.runId === opts.runId &&
          c.deployment === opts.deployment &&
          c.generation === 1 &&
          c.phase === "active",
      );
      impacted = c;
      ensure(lost || reply === 1);
      await barrier(store, c, true);
      switched = current;
    }
  } catch {
    return fail();
  }
}
