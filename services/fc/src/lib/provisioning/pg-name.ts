// Postgres identifiers are max 63 bytes. Names are interpolated into DDL
// (CREATE SCHEMA/ROLE/DATABASE cannot be parameterized), so callers re-assert
// the output matches /^[a-z0-9_]+$/ before use; the sanitizer guarantees that
// here.
const MAX_LEN = 63;

/** Shared advisory lock namespace for App schema migrations and reader grants. */
export const APP_MIGRATION_ADVISORY_NAMESPACE = 0x7c11;

function sanitize(input: string, prefix: string): string {
  const body = input.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  return `${prefix}${body}`.slice(0, MAX_LEN);
}

/** Hex-only form of a UUID (or any id), for embedding in identifiers. */
function idHex(id: string): string {
  return id.replace(/[^a-f0-9]/gi, "").toLowerCase();
}

// The role name is derived from the globally-unique appId, so it is unique
// across the whole Postgres cluster (roles are cluster-scoped).
export function appRoleName(appId: string): string {
  return sanitize(appId, "app_");
}

export function workbenchReaderRole(appId: string): string {
  return sanitize(appId, "app_sql_");
}

// One schema per app, inside the org's database. Layout:
// app_<slug>_<appIdHex>, with the slug truncated so the full 32-char appId hex
// suffix always fits within 63 bytes (4 + 26 + 1 + 32 = 63).
export function appSchemaName(slug: string, appId: string): string {
  const hex = idHex(appId);
  const slugBody = slug.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 26);
  return `app_${slugBody}_${hex}`.slice(0, MAX_LEN);
}

/**
 * One database per org (`public.orgs.id`). Layout: `tc_org_<orgIdHex>`.
 *
 * Hex-only so CREATE DATABASE never sees a hyphen. Prefix keeps the name
 * recognisable next to supabase/litellm DBs on the same instance.
 */
export function orgDatabaseName(orgId: string): string {
  const hex = idHex(orgId);
  if (!hex) throw new Error("orgId must contain hex digits");
  return `tc_org_${hex}`.slice(0, MAX_LEN);
}

export interface PgResources {
  restoreOperationId?: string;
  readerRevision?: string;
  databasePin?: PgReservation;
  appId: string;
  orgId: string;
  environmentId: string;
  functionNamingMode: "legacy" | "app_code" | "environment_code";
  database: string;
  schema: string;
  role: string;
  reader: string;
}

type PgTarget = { orgId: string; appId: string; slug: string; resources?: PgResources };

/** Shared by the binding resolver and Copy before the target app exists. */
export function pgNames({ orgId, appId, slug }: PgTarget, environmentId?: string) {
  const database = orgDatabaseName(orgId);
  if (environmentId === undefined) {
    return { database, schema: appSchemaName(slug, appId), role: appRoleName(appId), reader: workbenchReaderRole(appId) };
  }
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(environmentId)) {
    throw new Error("invalid database environment");
  }
  const suffix = environmentId.replaceAll("-", "");
  return { database, schema: "env_" + suffix, role: "env_" + suffix, reader: "env_sql_" + suffix };
}

/** Refuse mixed tenant or substituted identifiers before connecting as admin. */
export function checkedPgNames(target: PgTarget) {
  const r = target.resources;
  if (!r) return pgNames(target);
  const names = pgNames(target, r.functionNamingMode === "environment_code" ? r.environmentId : undefined);
  if (!r.environmentId || r.appId !== target.appId || r.orgId !== target.orgId ||
      !["legacy", "app_code", "environment_code"].includes(r.functionNamingMode) ||
      names.database !== r.database || names.schema !== r.schema || names.role !== r.role || names.reader !== r.reader) {
    throw new Error("database binding conflict");
  }
  return { database: r.database, schema: r.schema, role: r.role, reader: r.reader };
}

export type PgReservation = Pick<PgResources, "database" | "schema" | "role" | "reader"> & {
  account: string; region: string; instance: string; profile: string | null; endpoints: string;
};

/** A single credential-free host:port. Reject alternate driver destinations. */
function pgHost(raw: string): string {
  try {
    const url = new URL(raw);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !/^[a-z0-9.-]+$/i.test(url.hostname)
        || url.hash || /\\/.test(raw.split("://")[1].split(/[/?#]/)[0])
        || [...url.searchParams.keys()].some(key => /^(?:host|hostname|hostaddr|port|path|service|database|dbname|user|username|options)$/i.test(key))
        || (!url.port && process.env.PGPORT && process.env.PGPORT !== "5432")) throw Error();
    return url.hostname.toLowerCase() + ":" + (url.port || "5432");
  } catch {
    throw new Error("unverified database endpoint");
  }
}

export function pgEndpoints(adminUrl: string, appUrl?: string): string {
  return pgHost(adminUrl) + "/" + pgHost(appUrl?.trim() || adminUrl);
}

export function checkPgAdmin(target: { resources?: PgResources }, url: string) {
  const pin = target.resources?.databasePin;
  if (pin && pin.endpoints.split("/")[0] !== pgHost(url)) throw new Error("database endpoint conflict");
}
