import { lifecycleRpc } from "../app-lifecycle.js";
import { resolveAppPlatform } from "../app-platform/index.js";
import type { FcInventory, FcVersions } from "../app-platform/aliyun/versions.js";
import { usesPrivateFcOrigin } from "../apps-origin-auth.js";
import type { FcTarget, VersionRef } from "./fc-state.js";
import { uuid } from "./inventory.js";

type Candidate = { versionId: string; publisher: string; pending: boolean };
type Plan = FcInventory & { generation: string; revision: string; profile: string | null; candidates: Candidate[] };
type Ticket = Candidate & { operationId: string; target: FcTarget };
const after: Record<"list" | "schedule", string | null> = { list: null, schedule: null };
const previews = new Map<string, number>();
const day = 86_400_000;
const pair = (t: FcTarget) => t.appId + "/" + t.environmentId;
const same = (a: FcTarget, b: FcTarget) => pair(a) === pair(b) && a.functionName === b.functionName &&
  a.accountId === b.accountId && a.functionId === b.functionId && a.region === b.region;

function provider(profile: string | null) {
  const resolved = resolveAppPlatform(profile);
  if (!resolved.error) return resolved.platform?.compute.fcVersions?.();
}

export function fcRetention(db: any, env = process.env, resolve: (profile: string | null) => FcVersions | undefined = provider) {
  const rpc = (p_action: string, p_input: object) => lifecycleRpc(db, "fc_gc", { p_action, p_input });
  const enabled = () => usesPrivateFcOrigin(env) && env.APPS_FC_GC_ENABLED === "true" && env.APPS_FC_SINGLE_WRITER === "true";
  async function page(action: "schedule" | "list"): Promise<Array<{ environmentId: string; plan: Plan | null }>> {
    const rows = await lifecycleRpc(db, "environment_maintenance", { p_action: action, p_after: after[action] });
    if (!Array.isArray(rows) || rows.length > 8) throw Error("fc_gc_unverified");
    if (!rows.length) after[action] = null;
    for (const row of rows) {
      if (!uuid.test(row?.appId) || !uuid.test(row.environmentId)) throw Error("fc_gc_unverified");
      const { plan } = row;
      if (plan === null) continue;
      if (plan?.target?.appId !== row.appId || plan.target.environmentId !== row.environmentId)
        throw Error("fc_gc_unverified");
    }
    return rows;
  }
  return {
    async planFcGc(target: FcTarget, now: number): Promise<VersionRef[]> {
      if (!Number.isFinite(now) || !usesPrivateFcOrigin(env) || !uuid.test(target.appId) || !uuid.test(target.environmentId)) return [];
      // DB time is authoritative for scan and failed-version cutoffs.
      const [plan] = await rpc("list", { pairs: [pair(target)] });
      if (!plan || !same(plan.target, target)) return [];
      return plan.candidates.filter(c => !c.pending).map(({versionId}) => ({target,versionId}));
    },
    async runFcGcTick(deadlineMs: number) {
      const result = { deleted: 0, skipped: 0 };
      const write = enabled();
      if (!usesPrivateFcOrigin(env) || !(deadlineMs > Date.now() + 1500)) return result;
      const check = () => {
        if (Date.now() + 500 >= deadlineMs) throw Error("fc_gc_deadline");
      };
      const run = async () => {
        const action = write ? "schedule" : "list";
        for (const [key, expiry] of previews) {
          if (expiry > Date.now()) break;
          previews.delete(key);
        }
        for (const { environmentId, plan } of await page(action)) {
          check();
          // Never skip the unprocessed tail when the deadline cuts a page short.
          after[action] = environmentId;
          if (!plan) continue;
          const key = pair(plan.target);
          if (!write && previews.has(key)) continue;
          let candidate = plan.candidates[0];
          let ticket: Ticket | undefined;
          let attempted = false;
          let granted = false;
          try {
            if (!write) previews.set(key, Date.now() + day);
            if (!candidate) {
              if (write) await rpc("skip", plan);
              result.skipped++;
              continue;
            }
            const ops = resolve(plan.profile);
            if (!ops?.checkGc || !ops.absent) throw Error("fc_gc_unverified");
            let present = await ops.checkGc(plan, candidate.versionId);
            // A still-visible ambiguous write never authorizes a retry.
            // It must not prevent cleaning a different eligible version.
            for (const next of plan.candidates.slice(1)) {
              if (!candidate.pending || !present) break;
              check();
              candidate = next;
              present = await ops.checkGc(plan, candidate.versionId);
            }
            const { versionId, pending, publisher } = candidate;
            const ref = { target: plan.target, versionId };
            if (plan.versions[versionId] !== publisher) throw Error("fc_gc_unverified");
            if (!write) { result.skipped++; continue; }
            const claim = async () => {
              check();
              if (!enabled()) throw Error("fc_gc_disabled");
              attempted = true;
              const receipt: Ticket = await rpc("claim", { ...plan, versionId });
              if (!receipt?.operationId || !same(receipt.target,plan.target) || receipt.versionId !== versionId ||
                  receipt.publisher !== publisher || receipt.pending !== pending) throw Error("fc_gc_conflict");
              ticket = receipt;
              check();
              if (!enabled()) throw Error("fc_gc_disabled");
              // Only this callback can authorize the provider write. Once
              // it returns, every error is potentially post-dispatch.
              granted = true;
            };
            if (pending) {
              // An earlier attempt may still be in flight. Never reissue it.
              await claim();
            } else {
              if (!present) throw Error("fc_gc_missing");
              check();
              try { await ops.remove(ref, claim); }
              catch (error) {
                // A lost write response still permits the same read-only
                // confirmation as a successful response. Never redispatch.
                if (!ticket || !granted) throw error;
              }
            }
            check();
            if (!ticket || !(await ops.absent(ref))) throw Error("fc_gc_unknown");
            if (await rpc("absent", ticket) !== true) throw Error("fc_gc_unknown");
            result.deleted++;
          } catch {
            result.skipped++;
            console.warn("FC version cleanup incomplete", plan.target.environmentId);
            if (ticket && !ticket.pending && !granted) {
              await lifecycleRpc(db, "fc_gc_cancel", { p_ticket: ticket }).catch(() => {
                console.warn("FC version cancellation unconfirmed", plan.target.environmentId);
              });
            } else if (ticket) await rpc("unknown", ticket).catch(() => {});
            else if (write && !attempted && Date.now() + 500 < deadlineMs) await rpc("skip", plan).catch(() => {});
          }
        }
      };
      // An SDK read can outlive the HTTP heartbeat. The last pre-write
      // callback above checks the deadline even after the DB round trip.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([run(), new Promise<void>(done => { timer = setTimeout(done, deadlineMs - Date.now()); })]);
      } finally { clearTimeout(timer); }
      return {...result};
    },
  };
}
