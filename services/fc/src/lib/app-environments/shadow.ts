import { createClient } from "@supabase/supabase-js";
import { isDeepStrictEqual } from "node:util";
import { classify, type Snapshot, type Decision } from "./classify.js";
import { uuid } from "./inventory.js";

function config(c: Snapshot["current"] | null) {
  if (!c) return null;
  const { auth, variablesRevision, policyRevision, credentialRefs } = c;
  return { auth, variablesRevision, policyRevision, credentialRefs };
}

function plan(s: Snapshot, d: Decision) {
  const { disposition, group, branch, warnings, servingId, attemptId } = d;
  const h = s.historical;
  return {
    disposition,
    group,
    branch,
    warnings,
    servingId,
    attemptId,
    attemptResult: s.latestAttempt?.result ?? null,
    current: config(s.current),
    historical: h && {
      id: h.id,
      recovery: h.recovery,
      config: config(h.config),
      revision: h.revision && { kind: h.revision.kind, value: h.revision.value },
    },
    resources: s.resources.map(({ kind, id, account, region, prefix, version, login, permissions }) => ({
      kind,
      id,
      account,
      region,
      prefix,
      version,
      login,
      permissions,
    })),
  };
}

type Rpc = (
  name: "stage_app_environment",
  args: {
    p_app_id: string;
    p_revision: string;
    p_plan: ReturnType<typeof plan>;
  },
) => PromiseLike<{ data: unknown; error: unknown }>;

function writer(deployment: Snapshot["deployment"]): Rpc {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const pins = JSON.parse(process.env.APP_INVENTORY_PINS || "{}")[deployment];
  if (!url || !key || pins?.platform !== url) throw Error();
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  }).schema("amux");
  return (name, args) => client.rpc(name, args);
}

export async function stage(s: Snapshot, d: Decision, rpc?: Rpc): Promise<string> {
  const decision = classify(s);
  if (decision.disposition !== "ready" || !isDeepStrictEqual(d, decision)) throw Error("shadow_not_ready");
  try {
    const { data, error } = await (rpc ?? writer(s.deployment))("stage_app_environment", {
      p_app_id: s.appId,
      p_revision: s.sourceRevision,
      p_plan: plan(s, decision),
    });
    if (!error && typeof data === "string" && uuid.test(data)) return data;
  } catch {
    // Never propagate request bodies, constraint details or connection errors.
  }
  throw Error("shadow_stage_failed");
}
