import { runtimeEntry } from "./runtime-auth.js";
import { appOrigins } from "../apps-public-host.js";
import type { LookupVanityApp } from "../apps-vanity.js";
import { environmentCode } from "./create.js";
import { environmentUnavailable } from "./resolve.js";

export type EntryBinding = {
  consumeCron?: (claim: string, job: string) => Promise<boolean>;
  sessionVersion?: string;
  sessionActive?: (sessionId: string, logout?: boolean) => Promise<boolean>;
  authorizeEntry?: (userId: string) => Promise<boolean>;
  multi?: boolean;
  environmentId?: string;
  initialEnvironmentId?: string;
  environmentCode?: string;
};

/** Only after verifying the cookie signature, expiry, audience and exact App ID. */
export function acceptLegacySession(appId: string, entryId: string, initialId: string): boolean {
  return !!appId && !!initialId && entryId === initialId;
}

// Read the app policy, migration and composite FK in one service-role snapshot.
// The two mutable default FKs never participate in this join.
const bindingColumns = "default_environment_id,default_work_environment_id,multi_environment_enabled_at,"
  + "owned:app_environments!app_environments_app_id_fkey(id),"
  + "app_environment_migrations(app_id,initial_environment_id,phase,app_environments(app_id,id,code,lifecycle))";

export async function readEntryRows(db: any, columns: string, query: (selection: any) => any) {
  const result = await query(db.from("apps").select(columns + ", " + bindingColumns));
  if (result.error?.code !== "PGRST200" && result.error?.code !== "42703") return result;
  // A stale schema cache on an expanded deployment must not disable validation.
  const probe = await db.from("apps").select("default_environment_id").limit(0);
  if (probe.error?.code === "42703" && probe.error.message === "column apps.default_environment_id does not exist") {
    return query(db.from("apps").select(columns));
  }
  return result;
}

export function entryBinding(row: any): EntryBinding {
  const mapping = row.app_environment_migrations;
  if (!mapping && (row.default_environment_id || row.default_work_environment_id ||
      row.multi_environment_enabled_at || row.owned?.length)) environmentUnavailable();
  if (!mapping || mapping.phase === "legacy" || mapping.phase === "shadow") {
    if (row.function_naming_mode === "environment_code") environmentUnavailable();
    return {};
  }
  const initial = mapping.app_environments;
  if (mapping.phase !== "active" || mapping.app_id !== row.id || !initial?.id ||
      initial.id !== mapping.initial_environment_id || initial.app_id !== row.id || initial.lifecycle !== "active") {
    environmentUnavailable();
  }
  return { environmentId: initial.id, initialEnvironmentId: mapping.initial_environment_id, environmentCode: environmentCode(initial.code) };
}

async function defaultLookup(host: string) {
  const { makeSupabaseVanityLookup } = await import("../apps-vanity.js");
  const { createServiceRoleClient } = await import("../supabase.js");
  return makeSupabaseVanityLookup(createServiceRoleClient)(host);
}

export async function resolveEntry(host: string, lookup: LookupVanityApp = defaultLookup, env = process.env) {
  const app = await lookup(host);
  if (!app) return null;
  const name = host.split(":")[0].trim().toLowerCase();
  const origin = appOrigins(app, env).find(url => new URL(url).hostname === name);
  return origin ? { appId: app.id, appEnvironmentId: app.environmentId ?? null, environmentId: app.environmentId ?? null, origin } : null;
}

/** Pin a resolved host to a fresh serving snapshot. The lookup above only
 * discovers candidates. Recheck host ownership against this returned row. */
export async function servingEntry(db: any, row: any, requestedId?: string) {
  if (!row.multi_environment_enabled_at && row.app_environment_migrations?.phase !== "active") {
    const binding = entryBinding(row);
    return requestedId && binding.environmentId !== requestedId ? null : { row, binding };
  }
  if (!row.multi_environment_enabled_at) {
    const initial = entryBinding(row);
    if (requestedId && requestedId !== initial.environmentId) return null;
  }
  // A stale runtime response must not re-open the permanently retired
  // legacy host. Explicit sibling hosts still resolve independently.
  const mapping = row.app_environment_migrations;
  if (mapping?.app_environments?.lifecycle === "purged" &&
      (!requestedId || requestedId === mapping.initial_environment_id)) return null;
  const snapshot = await runtimeEntry(db, row.id, requestedId);
  if (!snapshot) return null;
  const environmentId = snapshot.app_environment_id;
  const restricted = environmentId !== snapshot.initial_environment_id;
  const binding: EntryBinding = {
    environmentId, initialEnvironmentId: snapshot.initial_environment_id,
    environmentCode: environmentCode(snapshot.code), sessionVersion: snapshot.session_version,
    multi: snapshot.multi,
    async sessionActive(sessionId, logout = false) {
      const {data, error} = await db.rpc("entry_session_active", {
        p_environment: environmentId, p_session: sessionId, p_logout: logout,
      });
      if (error) environmentUnavailable();
      return data === true;
    },
    ...(restricted && snapshot.auth_mode === "none" && {
      async consumeCron(claim: string, job: string) {
        const { data, error } = await db.rpc("consume_environment_cron", {
          p_claim: claim, p_app: row.id, p_environment: environmentId, p_job: job,
        });
        return !error && data === true;
      },
    }),
    ...(restricted && { async authorizeEntry(userId: string) {
      const current = await runtimeEntry(db, row.id, environmentId, userId);
      return current?.session_version === snapshot.session_version;
    }}),
  };
  // A test site always requires membership, including otherwise public paths.
  // Retain the original path rules for the second, site-level check.
  if (restricted && snapshot.auth_mode !== "platform") {
    Object.assign(snapshot, {auth_mode:"platform", auth_scope:"all", auth_rules:[], auth_audience:"any"});
  }
  return {row: {...row, ...snapshot}, binding};
}
