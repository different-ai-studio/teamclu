import { createClient } from "@supabase/supabase-js";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { uuid } from "./inventory.js";

type Deployment = "dev" | "prod";
type Edge = {
  routeId: string;
  gatewayId: string;
  providerAppId: string;
  method: string;
  path: string;
  enabled: boolean;
  intended: string[];
  actual: string[];
};
export type ApiEvidence = {
  appId: string;
  appIds: string[];
  state: "ready" | "wait" | "block";
  staged: boolean;
  revision: string;
  gateways: string[];
  edges: Edge[];
};
export type ApiResult = (ApiEvidence & { observedAt?: string }) | { state: "block" };
type Source = {
  platform: string;
  file?: string;
  rpc: (
    name: "app_environment_api_evidence",
    args: { p_app_id: string },
  ) => PromiseLike<{ data: unknown; error: unknown }>;
};

function source(deployment: Deployment): Source {
  const platform = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const pin = JSON.parse(process.env.APP_INVENTORY_PINS || "{}")[deployment];
  if (!platform || !key || platform !== pin?.platform) throw Error();
  const client = createClient(platform, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  }).schema("amux");
  return { platform, file: pin.apiReadback, rpc: (name, args) => client.rpc(name, args) };
}

function ids(xs: string[]) {
  return (
    Array.isArray(xs) && xs.every((x, i) => typeof x === "string" && uuid.test(x) && (!i || xs[i - 1] < x))
  );
}

function valid(e: ApiEvidence, appId: string) {
  return (
    e?.appId === appId &&
    ids(e.appIds) &&
    e.appIds.includes(appId) &&
    ids(e.gateways) &&
    typeof e.staged === "boolean" &&
    typeof e.revision === "string" &&
    /^[0-9a-f]{64}$/.test(e.revision) &&
    Array.isArray(e.edges) &&
    e.edges.every(
      (r, i) =>
        uuid.test(r.routeId) &&
        (!i || e.edges[i - 1].routeId < r.routeId) &&
        e.gateways.includes(r.gatewayId) &&
        e.appIds.includes(r.providerAppId) &&
        typeof r.enabled === "boolean" &&
        typeof r.method === "string" &&
        typeof r.path === "string" &&
        ids(r.intended) &&
        ids(r.actual) &&
        r.intended.every((x) => e.appIds.includes(x)) &&
        r.actual.every((x) => r.enabled && r.intended.includes(x)),
    )
  );
}

// Independent operator inventory, never request JSON or an A1 output file.
// Compare the whole per-app record, including disabled/partial grants and empty gateways.
async function observe(s: Source, deployment: Deployment, e: ApiEvidence, audit?: { runId: string }): Promise<string | null> {
  if (!s.file) return null;
  if (!isAbsolute(s.file)) throw Error();
  const handle = await open(s.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 16_777_216)
      throw Error();
    const records = JSON.parse(await handle.readFile("utf8"));
    const matches = records.filter((r: { appId: string }) => r.appId === e.appId);
    if (matches.length !== 1) return null;
    const { observedAt, runId, ...proof } = matches[0];
    const { staged: _staged, ...expected } = e;
    const age = Date.now() - Date.parse(observedAt);
    if (
      (audit && (!audit.runId || runId !== audit.runId)) ||
      typeof observedAt !== "string" ||
      !(age >= 0 && age <= 300_000) ||
      new Date(observedAt).toISOString() !== observedAt ||
      !isDeepStrictEqual(proof, { ...expected, deployment, platform: s.platform })
    )
      return null;
    return observedAt;
  } finally {
    await handle.close();
  }
}

// Compatibility callers only need a fail-closed verdict. The audit runner
// must distinguish missing operator proof from a failed probe.
export function buildApiReader(
  deployment: Deployment,
  adapter?: Source,
  audit?: { runId: string },
) {
  return async (appId: string): Promise<ApiResult> => {
    try {
      if (!uuid.test(appId)) return { state: "block" };
      const s = adapter ?? source(deployment);
      const { data, error } = await s.rpc("app_environment_api_evidence", { p_app_id: appId });
      const e = data as ApiEvidence;
      if (error || !valid(e, appId) || !["wait", "block", "ready"].includes(e.state)) throw Error();
      if (e.state === "wait") return e;
      if (e.state !== "ready") return { state: "block" };
      // An empty platform set can also mean lost associations. Only a
      // matching independent observation establishes the absence of grants.
      const observedAt = await observe(s, deployment, e, audit).catch((err) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      return observedAt ? { ...e, observedAt } : { state: "block" };
    } catch {
      if (audit) throw Error("api_probe_failed");
      return { state: "block" };
    }
  };
}

// The integrated inventory itself requires Stage 2B. Missing RPCs never prove absence.
export async function verifyApiEdges(appId: string): Promise<"absent" | "ready" | "wait" | "block"> {
  try {
    const pins = JSON.parse(process.env.APP_INVENTORY_PINS || "{}");
    const targets = (["dev", "prod"] as const).filter((d) => pins[d]?.platform === process.env.SUPABASE_URL);
    if (targets.length === 1) return (await buildApiReader(targets[0])(appId)).state;
  } catch {
    // Invalid operator configuration.
  }
  return "block";
}
