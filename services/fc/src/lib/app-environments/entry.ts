import { appOrigins } from "../apps-public-host.js";
import type { LookupVanityApp } from "../apps-vanity.js";
import { environmentCode } from "./create.js";
import { environmentUnavailable } from "./resolve.js";

export type EntryBinding = {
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
  return origin ? { appId: app.id, environmentId: app.environmentId ?? null, origin } : null;
}
