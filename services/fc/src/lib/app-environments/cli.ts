import { createClient } from "@supabase/supabase-js";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { activate, activeEvidence, CutoverBusy, type SwitchServices } from "./activate.js";
import { buildApiReader } from "./api.js";
import {
  check,
  digest,
  fingerprint,
  fresh,
  reconcile,
  type Baseline,
  type Check,
  type Snapshot,
  type Target,
} from "./audit.js";
import { auditRun, type Options } from "./audit-run.js";
import { classify } from "./classify.js";
import { buildReader } from "./evidence.js";
import { collectAll, uuid, type InventorySnapshot } from "./inventory.js";
import { stage } from "./shadow.js";

export type Services = Partial<SwitchServices> & {
  inventory(): ReturnType<typeof collectAll>;
  api: ReturnType<typeof buildApiReader>;
  target(appId: string): Promise<Target>;
  stage(s: InventorySnapshot): Promise<string>;
  stageEdges(ids: string[]): Promise<void>;
};

export function services(deployment: Options["deployment"], runId: string): Services {
  const client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  }).schema("amux");
  return {
    async cutover(id) {
      const { data, error } = await client.rpc("app_environment_cutover", { p_app_id: id });
      if (error) throw Error();
      return data;
    },
    async activate(req) {
      const { data, error } = await client.rpc("activate_app_environment", {
        p_app_id: req.appId,
        p_revision: req.sourceRevision,
        p_generation: req.generation,
        p_target_revision: req.targetRevision,
        p_api_revision: req.apiRevision,
        p_initial_id: req.initialId,
        p_deployment: req.deployment,
        p_run_id: req.runId,
      });
      if (error?.code === "55P03" || (error?.code === "55000" && error.message === "cutover_busy"))
        throw new CutoverBusy();
      if (error) throw Error();
      return data;
    },
    async freeze(req) {
      const { error } = await client.rpc("freeze_environment_writes", {
        p_app_id: req.appId,
        p_deployment: req.deployment,
        p_run_id: req.runId,
        p_initial_id: req.initialId,
        p_generation: req.generation,
      });
      if (error) throw Error();
    },
    inventory: () => collectAll(buildReader(deployment)),
    api: buildApiReader(deployment, undefined, { runId }),
    async target(appId) {
      const { data, error } = await client.rpc("app_environment_audit", { p_app_id: appId });
      if (error || !data || data.appId !== appId) throw Error();
      return data;
    },
    stage: (s) => stage(s, classify(s)),
    async stageEdges(ids) {
      const { error } = await client.rpc("stage_api_environment_edges", { p_app_ids: ids });
      if (error) throw Error();
    },
  };
}

export function options(args: string[]): Options {
  const [command, ...rest] = args;
  const { values, tokens } = parseArgs({
    args: rest,
    tokens: true,
    options: {
      deployment: { type: "string" },
      "run-id": { type: "string" },
      out: { type: "string" },
      apply: { type: "boolean" },
    },
  });
  const { deployment, out, apply } = values,
    runId = values["run-id"];
  if (
    (command !== "inventory" &&
      command !== "shadow" &&
      command !== "verify" &&
      command !== "activate" &&
      command !== "resume") ||
    (deployment !== "dev" && deployment !== "prod") ||
    !runId ||
    !/^[A-Za-z0-9_-]{1,80}$/.test(runId) ||
    !out ||
    (command !== "shadow" && !!apply !== (command === "activate" || command === "resume")) ||
    tokens.length !== Object.keys(values).length
  )
    throw Error();
  return { command, deployment, out, runId, apply: !!apply };
}

export type Inventory = {
  startedAt: string;
  orphans: string;
  rows: Record<string, { fields: Baseline; sourceRevision: string; initialId: string; active?: boolean }>;
};
export type Receipt = {
  appId: string;
  initialId: string;
  code: string;
  sourceRevision: string;
  targetRevision: string;
  apiRevision: string;
  generation: number;
  phase: string;
  checkedAt: string;
  observedAt: string;
  apiObservedAt: string;
};
const success = (row: Check) => row.status === "PASS" || row.status === "PASS_WITH_WARNINGS";

export async function execute(
  opts: Options,
  store: Awaited<ReturnType<typeof auditRun>>,
  io?: Services,
  signal?: AbortSignal,
) {
  const { command, apply, deployment } = opts;
  if (command === "activate" || command === "resume")
    return activate(opts, store, io ?? services(deployment, opts.runId), signal);
  const inventory = command === "inventory",
    verify = command === "verify";
  const checks = new Map<string, Check>();
  let current: string,
    orphanCount = 0;
  const pending = (appId: string): Check => ({
    appId,
    status: "UNPROCESSED",
    changedFields: [],
    reasonCodes: [],
  });
  async function finish(code: number) {
    await store.report([...checks.values()], code, orphanCount);
    return code;
  }
  try {
    // A failed or interrupted probe must never leave a previous acceptance
    // usable by the activation worker. Run one collector per run ID.
    if (verify || apply) await store.save("verify", null);
    if (apply) await store.save("shadow", null);
    await store.validatePaths();
    io ??= services(deployment, opts.runId);
    const original = inventory ? null : await store.load<Inventory>("inventory");
    if (original) for (const id of Object.keys(original.rows)) checks.set(id, pending(id));
    const { snapshots, orphans } = await io.inventory();
    orphanCount = orphans.length;
    const ids = snapshots.map((s) => s.appId);
    for (const id of ids) checks.set(id, pending(id));
    const orphanDigest = digest({ orphans });
    if (
      !ids.length ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !uuid.test(id)) ||
      (original &&
        (checks.size !== ids.length ||
          ids.some((id) => !original.rows[id]) ||
          original.orphans !== orphanDigest))
    ) {
      for (const id of checks.keys())
        if (
          !ids.includes(id) ||
          !original?.rows[id] ||
          ids.indexOf(id) !== ids.lastIndexOf(id) ||
          original?.orphans !== orphanDigest
        )
          checks.set(id, { ...pending(id), status: "FAILED", reasonCodes: ["inventory_drift"] });
      return finish(1);
    }
    const { startedAt, records } = await store.observations(ids, original?.startedAt);
    const baseline: Inventory = { startedAt, orphans: orphanDigest, rows: {} };
    const prior = verify ? await store.load<Record<string, Receipt>>("shadow") : null;
    const rows = new Map<string, Snapshot>();
    // Complete a read-only preflight before writing even the first candidate.
    for (const s of snapshots) {
      if (signal?.aborted) return finish(2);
      current = s.appId;
      const t = await io.target(current);
      const row: Snapshot = { ...s, target: t, proof: records.get(current), api: await io.api(current) };
      rows.set(current, row);
      const old = original?.rows[current],
        p = prior?.[current];
      const result = reconcile(old?.fields, row, verify ? p?.initialId : undefined, verify);
      if (t.phase === "active" && t.mode !== "environment_code") {
        if (
          !(await activeEvidence(
            opts,
            store,
            row,
            await io.cutover(current),
            inventory || old?.active === true,
          ))
        ) {
          checks.set(current, check(row, "BLOCKED", "refresh_post_commit"));
          return finish(2);
        }
      }
      if (
        s.deployment !== deployment ||
        (old?.initialId && old.initialId !== t.initialId) ||
        (!t.initialId &&
          (t.count !== 0 || t.defaultId !== null || t.workId !== null || t.phase !== null || t.multi)) ||
        (verify &&
          (!p ||
            p.code !== t.code ||
            (t.phase === "shadow" && (p.phase !== "shadow" || t.targetRevision !== p.targetRevision)) ||
            (p.phase === "active" &&
              (t.phase !== "active" ||
                p.targetRevision !== t.targetRevision ||
                p.generation !== t.generation)) ||
            ("revision" in row.api && row.api.revision !== p.apiRevision) ||
            row.proof.observedAt < p.observedAt))
      ) {
        checks.set(current, check(row, "FAILED", "identity_drift"));
        return finish(1);
      }
      if (
        p &&
        success(result) &&
        row.api.state === "ready" &&
        (row.proof.observedAt < p.checkedAt || row.api.observedAt < p.checkedAt)
      ) {
        checks.set(current, check(row, "BLOCKED", "refresh_observations"));
      } else checks.set(current, result);
      if (result.status === "FAILED") return finish(1);
      baseline.rows[current] = {
        fields: fingerprint(row),
        sourceRevision: s.sourceRevision,
        initialId: t.initialId,
        active: t.phase === "active",
      };
    }
    if (![...checks.values()].every(success)) return finish(2);
    if (signal?.aborted) return finish(2);
    if (inventory) {
      await finish(0);
      await store.save("inventory", baseline, true);
      return 0;
    }
    if (command === "shadow" && !apply) return finish(0);
    const receipts: Record<string, Receipt> = {};
    if (apply) {
      for (const id of ids) checks.set(id, pending(id));
      for (const row of rows.values()) {
        if (signal?.aborted) return finish(2);
        current = row.appId;
        const pinned = await store.candidate(current);
        const t = row.target;
        if (
          pinned &&
          (pinned.initialId !== t.initialId ||
            pinned.code !== t.code ||
            (t.phase === "shadow" && t.targetRevision !== pinned.targetRevision))
        )
          throw Error();
        // New census after source drift can refresh a prior candidate. Never
        // rewrite an already verified shadow or an active writer on retry.
        const id =
          !t.initialId || (t.phase === "shadow" && !pinned && t.revision !== row.sourceRevision)
            ? await io.stage(row)
            : t.initialId;
        row.target = await io.target(current);
        const result = reconcile(original.rows[current].fields, row, id, false);
        if (!success(result)) {
          checks.set(current, result);
          return finish(result.status === "FAILED" ? 1 : 2);
        }
        if (!pinned)
          await store.save(
            "candidate-" + current,
            { initialId: id, code: row.target.code, targetRevision: row.target.targetRevision },
            true,
          );
        checks.set(current, check(row, "SKIPPED", "awaiting_component"));
      }
      // The API ledger includes the initial IDs, so the first pass may have to
      // stop here until independent readbacks have been refreshed.
      for (const id of ids) checks.set(id, pending(id));
      const seen = new Set<string>();
      for (const row of rows.values()) {
        if (signal?.aborted) return finish(2);
        current = row.appId;
        if (seen.has(current)) continue;
        const api = await io.api(current);
        if (api.state !== "ready") {
          checks.set(current, check(row, "BLOCKED", "api_unverified"));
          return finish(2);
        }
        for (const id of api.appIds) {
          current = id;
          const member = rows.get(id);
          if (!member || seen.has(id)) throw Error();
          member.api = await io.api(id);
          const result = reconcile(original.rows[id].fields, member, member.target.initialId, false);
          if (!success(result)) {
            checks.set(id, result);
            return finish(result.status === "FAILED" ? 1 : 2);
          }
          if (
            member.api.state !== "ready" ||
            !fresh(member.api.observedAt) ||
            member.api.revision !== api.revision ||
            digest(member.api.appIds) !== digest(api.appIds)
          )
            throw Error();
          seen.add(id);
        }
        if (signal?.aborted) return finish(2);
        current = row.appId;
        if (!api.staged) await io.stageEdges(api.appIds);
        for (const id of api.appIds) {
          current = id;
          const member = rows.get(id);
          member.api = await io.api(id);
          if (member.api.state === "ready" && member.api.revision !== api.revision) throw Error();
          const result = reconcile(original.rows[id].fields, member, member.target.initialId);
          checks.set(id, result);
          if (!success(result)) return finish(result.status === "FAILED" ? 1 : 2);
        }
      }
    }
    for (const row of rows.values()) {
      current = row.appId;
      const { target: t, api } = row;
      const result = reconcile(original.rows[current].fields, row, t.initialId);
      checks.set(current, result);
      if (result.status === "FAILED") return finish(1);
      if (success(result) && api.state === "ready") {
        receipts[current] = {
          appId: current,
          initialId: t.initialId,
          code: t.code,
          sourceRevision: row.sourceRevision,
          targetRevision: t.targetRevision,
          apiRevision: api.revision,
          generation: t.generation,
          phase: t.phase,
          checkedAt: new Date().toISOString(),
          observedAt: row.proof.observedAt,
          apiObservedAt: api.observedAt,
        };
      }
    }
    if (Object.keys(receipts).length !== ids.length || ![...checks.values()].every(success)) return finish(2);
    if (signal?.aborted) return finish(2);
    await finish(0);
    if (signal?.aborted) return finish(2);
    await store.save(command, receipts);
    return 0;
  } catch {
    if (current) checks.set(current, { ...pending(current), status: "FAILED", reasonCodes: ["audit_error"] });
    return finish(1);
  }
}

export async function run(
  args: string[],
  io?: Services,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<number> {
  try {
    const opts = options(args);
    const store = await auditRun(opts, env);
    return await execute(opts, store, io, signal);
  } catch {
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  process.exitCode = await run(process.argv.slice(2), undefined, process.env, controller.signal);
}
