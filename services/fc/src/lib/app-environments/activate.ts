import { digest, digestPattern, reconcile, type Check, type Snapshot } from "./audit.js";
import type { auditRun, Options } from "./audit-run.js";
import type { Inventory, Receipt, Services } from "./cli.js";
import type { ApiEvidence } from "./api.js";
import { uuid, type InventorySnapshot } from "./inventory.js";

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

// A fresh census can contain already migrated apps. Require the previous
// authenticated intent and successful readback, never adopt a competing run.
export async function activeEvidence(opts: Options, store: Store, row: Snapshot, c: Cutover, prior: boolean) {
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
      p.apiRevision === c.apiRevision &&
      digest(p.appIds) === digest(row.api.appIds),
  );
  if (c.runId !== opts.runId) {
    const original = await store.load<Inventory>("inventory", c.runId);
    ensure(
      (await store.load<string>("checked-" + row.appId, c.runId)) === digest(c) &&
        reconcile(original.rows[row.appId].fields, row, c.initialId).status.startsWith("PASS"),
    );
  }
  return true;
}

async function checked(store: Store, c: Cutover) {
  try {
    ensure((await store.load<string>("checked-" + c.appId)) === digest(c));
    return true;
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
    // validate a committed writer against the shadow and the
    // accepted per-app intent, then require another successful verify.
    const recoveryOnly = opts.command === "resume" && (await store.verifyInvalidated());
    const approved = await store.load<Record<string, Receipt>>(recoveryOnly ? "shadow" : "verify");
    ensure(
      ids.length && ids.every((id) => uuid.test(id)) && digest(Object.keys(approved).sort()) === digest(ids),
    );
    const inventoryDigest = digest(original);
    const approvalDigest = digest(approved);
    const authorize = () => store.authorize(inventoryDigest, approvalDigest);
    if (!recoveryOnly) await authorize();
    const active = new Set<string>();
    const unchecked = new Map<string, Cutover>();
    function owns(id: string, c: Cutover | null) {
      return (
        c?.deployment === opts.deployment &&
        c.runId === opts.runId &&
        c.appId === id &&
        c.initialId === approved[id].initialId &&
        c.phase === "active" &&
        c.generation === 1 &&
        c.frozen === false
      );
    }
    // Match each fresh row to the authenticated component, even if a probe
    // returns the same revision with different ownership or membership.
    async function probe(
      id: string,
      censusRow?: { snapshot: InventorySnapshot; receipt: Cutover | null },
    ): Promise<ApiEvidence> {
      current = id;
      const p = approved[id],
        base = original.rows[id];
      const c = censusRow ? censusRow.receipt : impacted?.appId === id ? impacted : await io.cutover(id);
      const owned = owns(id, c);
      const previous = impacted;
      if (!censusRow && owned && !previous) {
        impacted = c;
        if (await checked(store, c)) impacted = previous;
      }
      const s = censusRow?.snapshot ?? (await io.read(id));
      const t = await io.target(id);
      const api = await io.api(id);
      if (owned) impacted ??= c;
      const row: Snapshot = { ...s, target: t, api };
      const result = reconcile(base.fields, row, p.initialId);
      checks.set(id, result);
      ensure(
        result.status.startsWith("PASS") &&
          s.appId === id &&
          s.deployment === opts.deployment &&
          p.appId === id &&
          p.initialId === t.initialId &&
          p.code === t.code &&
          p.sourceRevision === s.sourceRevision &&
          base.sourceRevision === s.sourceRevision &&
          (!base.initialId || base.initialId === p.initialId) &&
          digestPattern.test(p.targetRevision) &&
          api.state === "ready" &&
          p.apiRevision === api.revision &&
          digest(p.appIds) === digest(api.appIds),
      );
      if (t.phase === "shadow") {
        ensure(
          c === null &&
            !active.has(id) &&
            p.phase === "shadow" &&
            p.generation === 0 &&
            p.targetRevision === t.targetRevision,
        );
        checks.set(id, pending(id));
      } else {
        if (t.mode === "environment_code") {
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
          await activeEvidence(opts, store, row, c, base.active === true);
        }
        active.add(id);
      }
      impacted = previous;
      return api;
    }
    async function census() {
      const { snapshots, orphans, orphanProof } = await io.inventory();
      orphanCount = orphans.length;
      const byId = new Map<string, InventorySnapshot>();
      const duplicates = new Set<string>();
      for (const row of snapshots) {
        if (byId.has(row.appId)) duplicates.add(row.appId);
        byId.set(row.appId, row);
        if (!checks.has(row.appId)) checks.set(row.appId, pending(row.appId));
      }
      const orphanDrift = digest({ orphans }) !== original.orphans ||
        digest(original.orphanProof ?? null) !== digest(orphanProof ?? null);
      const evidence: ApiEvidence[] = [];
      let drift = orphanDrift;
      // Recover a commit interrupted before its checked marker. Discover it
      // before probing any member, including those earlier in sort order.
      const receipts = new Map<string, Cutover | null>();
      unchecked.clear();
      for (const id of ids) {
        current = id;
        const c = await io.cutover(id);
        receipts.set(id, c);
        if (!owns(id, c)) continue;
        impacted = c;
        if (!(await checked(store, c))) unchecked.set(id, c);
        impacted = undefined;
      }
      const remaining = new Set(checks.keys());
      async function inspect(id: string) {
        current = id;
        remaining.delete(id);
        const s = byId.get(id);
        const c = receipts.get(id);
        if (!s || !original.rows[id] || duplicates.has(id)) {
          checks.set(id, { ...pending(id), status: "FAILED", reasonCodes: ["inventory_drift"] });
          drift = true;
          if (owns(id, c)) impacted ??= c;
          ensure(!impacted);
          return;
        }
        evidence.push(await probe(id, { snapshot: s, receipt: c }));
        if (orphanDrift)
          checks.set(id, { ...pending(id), status: "FAILED", reasonCodes: ["inventory_drift"] });
      }
      for (const [id, c] of unchecked) {
        impacted = c;
        for (const member of approved[id].appIds) if (remaining.has(member)) await inspect(member);
        impacted = undefined;
      }
      for (const id of remaining) await inspect(id);
      if (drift) return false;
      try {
        await io.gateways(evidence);
      } catch {
        for (const row of evidence)
          checks.set(row.appId, {
            ...pending(row.appId),
            status: "FAILED",
            reasonCodes: ["gateway_unverified"],
          });
        return false;
      }
      return true;
    }
    async function component(p: Receipt) {
      for (const id of p.appIds) await probe(id);
    }
    const members = new Set<string>();
    for (const id of ids) {
      if (members.has(id)) continue;
      const p = approved[id];
      ensure(p.appIds.includes(id));
      const membership = digest(p.appIds);
      for (const member of p.appIds) {
        ensure(
          !members.has(member) &&
            approved[member]?.apiRevision === p.apiRevision &&
            digest(approved[member].appIds) === membership,
        );
        members.add(member);
      }
    }
    if (!(await census())) return finish(1);
    if (recoveryOnly) {
      for (const id of active)
        checks.set(id, { ...pending(id), status: "BLOCKED", reasonCodes: ["refresh_verify"] });
      return finish(active.size ? 2 : 1);
    }
    await authorize();
    for (const [id, c] of unchecked) await store.save("checked-" + id, digest(c));
    for (const id of ids) {
      if (signal?.aborted) return finish(2);
      if (active.has(id)) continue;
      const next = approved[id];
      await component(next);
      if (active.has(id)) continue;
      current = id;
      await authorize();
      await store.save("accepted-" + id, next);
      if (signal?.aborted) return finish(2);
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
      ensure(owns(id, c));
      impacted = c;
      ensure(lost || reply === 1);
      active.add(id);
      // Keep the new writer at risk until all associated members agree.
      await component(next);
      await store.save("checked-" + id, digest(c));
      impacted = undefined;
    }
    if (!(await census())) return finish(1);
    await authorize();
    return finish(signal?.aborted ? 2 : 0);
  } catch {
    return fail();
  }
}
