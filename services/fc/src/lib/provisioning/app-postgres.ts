import { provisionWorkbenchReader } from "./app-sql-reader-provision.js";
import postgres from "postgres";
import { checkPgAdmin, checkedPgNames, appSchemaName, appRoleName, orgDatabaseName, type PgResources } from "./pg-name.js";
import { logPgNotice, withoutStatementContext } from "./pg-notice.js";

const SAFE_IDENT = /^[a-z0-9_]+$/;

function assertSafe(ident: string): void {
  if (!SAFE_IDENT.test(ident)) {
    throw new Error(`unsafe postgres identifier: ${JSON.stringify(ident)}`);
  }
}

export interface ProvisionParams {
  schema: string; // already-sanitized schema name (see pg-name.ts)
  role: string; // already-sanitized role name
  password: string; // generated secret for the scoped login role
  /**
   * Leave an existing role's password alone; `password` is used only when the
   * role has to be created. For work that runs BEFORE a deploy commits — the
   * migrations — and must not cut off the function still serving on the old
   * password if it fails.
   */
  preserveExistingPassword?: boolean;
}

// Returns the ordered, idempotent DDL statements that create the per-app schema
// + a login role scoped to ONLY that schema. CREATE SCHEMA/ROLE cannot be
// parameterized, so identifiers are interpolated AFTER assertSafe(); the
// password is the only value-position datum and is single-quote-escaped.
export function buildProvisionStatements({ schema, role, password, preserveExistingPassword }: ProvisionParams): string[] {
  assertSafe(schema);
  assertSafe(role);
  const pw = password.replace(/'/g, "''");
  return [
    `create schema if not exists ${schema}`,
    // Only the compatibility writer rotates a password on an existing role.
    `do $$ begin
       if exists (select 1 from pg_roles where rolname = '${role}') then
         ${preserveExistingPassword ? "null;" : `alter role ${role} with login password '${pw}';`}
       else
         create role ${role} login password '${pw}';
       end if;
     end $$`,
    `grant usage, create on schema ${schema} to ${role}`,
    `alter default privileges in schema ${schema} grant all on tables to ${role}`,
    `alter default privileges in schema ${schema} grant all on sequences to ${role}`,
    // Restore and migrations create relations as the App. Its owner rights
    // need no grant, and a SET-only provisioner cannot grant on its behalf.
    // Keep repairing grants on existing externally managed relations.
    `do $grants$
     declare obj record;
     begin
       for obj in
         select c.relname, c.relkind
         from pg_catalog.pg_class c
         join pg_catalog.pg_namespace n on n.oid = c.relnamespace
         where n.nspname = '${schema}' and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
           and c.relowner <> '${role}'::pg_catalog.regrole
         order by c.oid
       loop
         execute pg_catalog.format('grant all on %s %I.%I to %I',
           case when obj.relkind = 'S' then 'sequence' else 'table' end,
           '${schema}', obj.relname, '${role}');
       end loop;
     end $grants$`,
    `alter role ${role} set search_path = ${schema}`,
  ];
}

export type SqlExecutor = (sql: string) => Promise<void>;

export interface EnsureAppSchemaParams {
  resources?: PgResources;
  appId: string;
  slug: string;
  password: string;
  // Base URL of the org database (or legacy shared apps DB), used to compose
  // the app's own connection string (role + password + pinned search_path).
  baseUrl: string;
  /** See {@link ProvisionParams.preserveExistingPassword}. */
  preserveExistingPassword?: boolean;
}

export interface AppConnection {
  schema: string;
  role: string;
  database: string;
  connectionString: string;
}

/**
 * Re-encode the space in `options=-c search_path=…` as `%20`.
 *
 * `URLSearchParams` form-encodes a space as `+`, but a Postgres connection URI
 * is read per RFC 3986, where `+` is a literal plus and nothing else. libpq and
 * postgres.js both hand the server an option named `+search_path`, and it
 * answers `FATAL: unrecognized configuration parameter "+search_path"` — so
 * every deployed data_app failed on its first query, with a 500 that named
 * nothing.
 *
 * Only the `options` value is touched; a `+` anywhere else in the URL (a
 * password, say) is left exactly as the URL serializer wrote it.
 */
export function percentEncodeOptions(connectionString: string): string {
  return connectionString.replace(
    /([?&]options=)([^&]*)/,
    (_match, prefix: string, value: string) => prefix + value.replace(/\+/g, "%20"),
  );
}

export async function ensureAppSchema(
  exec: SqlExecutor,
  { appId, slug, password, baseUrl, preserveExistingPassword, resources }: EnsureAppSchemaParams,
): Promise<AppConnection> {
  const { schema, role } = resources
    ? checkedPgNames({ appId, slug, orgId: resources.orgId, resources })
    : { schema: appSchemaName(slug, appId), role: appRoleName(appId) };
  if (resources && new URL(baseUrl).pathname !== "/" + resources.database) throw new Error("database binding conflict");
  for (const stmt of buildProvisionStatements({ schema, role, password, preserveExistingPassword })) {
    await exec(stmt);
  }
  const database = decodeURIComponent(new URL(baseUrl).pathname.replace(/^\//, "")) || "postgres";
  return { schema, role, database, connectionString: appConnectionString(baseUrl, role, schema, password) };
}

export function appConnectionString(baseUrl: string, role: string, schema: string, password: string): string {
  const u = new URL(baseUrl);
  u.username = role;
  u.password = password;
  u.searchParams.set("options", `-c search_path=${schema}`);
  return percentEncodeOptions(u.toString());
}

/** Rewrite a postgres URL so it targets `database` (pathname). */
export function withDatabaseName(adminUrl: string, database: string): string {
  assertSafe(database);
  const u = new URL(adminUrl);
  u.pathname = `/${database}`;
  return u.toString();
}

/**
 * The provisioning connection. `onnotice` keeps postgres.js from printing a
 * notice whole: the role statements carry the app's password (pg-notice.ts).
 */
export function connectForProvisioning(url: string): ReturnType<typeof postgres> {
  return postgres(url, { max: 1, prepare: false, idle_timeout: 5, connect_timeout: 10, onnotice: logPgNotice });
}

/**
 * Idempotent CREATE DATABASE for an org.
 *
 * Postgres has no `CREATE DATABASE IF NOT EXISTS` on the versions we run, so
 * we probe `pg_database` first. Must not run inside a multi-statement
 * transaction with other DDL.
 */
export async function ensureOrgDatabaseExists(
  adminUrl: string,
  orgId: string,
  connect: (url: string) => ReturnType<typeof postgres> = connectForProvisioning,
): Promise<string> {
  const database = orgDatabaseName(orgId);
  assertSafe(database);
  const sql = connect(adminUrl);
  try {
    const rows = await sql<{ exists: number }[]>`
      select 1 as exists from pg_database where datname = ${database}
    `;
    if (rows.length === 0) {
      // Identifier already assertSafe'd — CREATE DATABASE cannot take a param.
      await sql.unsafe(`CREATE DATABASE ${database}`);
    }
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
  return database;
}

export interface ProvisionAppPostgresParams {
  resources?: PgResources;
  orgId: string;
  appId: string;
  slug: string;
  password: string;
  workbenchReaderPassword?: string;
  /** A durable release must authenticate before migrations and again before FC. */
  verifyLogin?: boolean;
  /** See {@link ProvisionParams.preserveExistingPassword}. */
  preserveExistingPassword?: boolean;
}

/**
 * Org DB + per-app schema in one shot.
 *
 * `adminUrl` is a superuser (or CREATEDB) connection — typically the self-host
 * compose Postgres (`…/postgres`), not a pre-created shared apps database.
 * Creates `tc_org_<orgIdHex>` if missing, then schema + role inside it.
 */
export async function provisionAppPostgres(
  adminUrl: string,
  params: ProvisionAppPostgresParams,
  connect: (url: string) => ReturnType<typeof postgres> = connectForProvisioning,
): Promise<AppConnection> {
  const names = checkedPgNames(params);
  checkPgAdmin(params, adminUrl);
  const restore = params.resources?.restoreOperationId;
  if (restore) {
    // Suspended redeploys use only the independent migrator role. Never
    // recreate an absent role, repair grants or test LOGIN before FC ACK.
    const { database, schema, role } = names;
    const url = withDatabaseName(adminUrl, database);
    const db = connect(url);
    try {
      const [row] = await db`select shobj_description(oid,'pg_authid') as tag from pg_catalog.pg_roles
        where rolname=${role} and not rolcanlogin and to_regnamespace(${schema}) is not null`;
      if (!row?.tag?.startsWith("teamclu-offline:" + restore + ":")) throw new Error("Unverified suspended role");
      return { ...names, connectionString: appConnectionString(url, role, schema, params.password) };
    } finally { await db.end({ timeout: 1 }); }
  }
  const database = await ensureOrgDatabaseExists(adminUrl, params.orgId, connect);
  const orgDbUrl = withDatabaseName(adminUrl, database);
  const sql = connect(orgDbUrl);
  try {
    const ensure = (db: ReturnType<typeof postgres> | postgres.TransactionSql) => ensureAppSchema(async statement => {
      await db.unsafe(statement).catch((err) => { throw withoutStatementContext(err); });
    }, {
      resources: params.resources,
      appId: params.appId,
      slug: params.slug,
      password: params.password,
      baseUrl: orgDbUrl,
      preserveExistingPassword: params.verifyLogin || params.preserveExistingPassword,
    });
    const reader = params.workbenchReaderPassword;
    if (!reader && !params.verifyLogin) return await ensure(sql);
    const connection = await sql.begin(async tx => {
      const conn = await ensure(tx);
      if (reader) await provisionWorkbenchReader(tx, params, reader);
      return conn;
    });
    if (params.verifyLogin) await probeAppLogin(connection.connectionString, connection);
    return connection;
  } catch (error) {
    // A server error can echo the password-bearing statement in its context.
    if (params.verifyLogin) throw new Error("Cannot verify App database provisioning");
    throw error;
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}

/** The caller constructs this URL from the platform admin endpoint and
 * checked names. Neither a provider URL nor its query options reach the driver. */
export async function probeAppLogin(connection: string, r: Pick<AppConnection, "role" | "database" | "schema">) {
  const sql = connectForProvisioning(connection);
  try {
    const [row] = await sql`
      select current_database() as db, current_user as login, current_schema() as schema,
        has_schema_privilege(current_schema(), 'USAGE') and has_schema_privilege(current_schema(), 'CREATE') as allowed
      from pg_catalog.pg_roles where rolname=current_user and rolcanlogin
        and not rolsuper and not rolcreaterole and not rolcreatedb and not rolreplication and not rolbypassrls`;
    if (row?.db !== r.database || row.login !== r.role || row.schema !== r.schema || !row.allowed) throw Error();
  } catch {
    throw new Error("Cannot verify App database login");
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}

let _adminSql: ReturnType<typeof postgres> | null = null;

/**
 * Admin connection pointed at whatever APPS_DB_ADMIN_URL names.
 *
 * Prefer {@link provisionAppPostgres} for new deploys (per-org DB). This
 * helper remains for call sites that only need a raw executor against the
 * admin URL.
 */
export function getAppsAdminExecutor(): SqlExecutor {
  const url = process.env.APPS_DB_ADMIN_URL;
  if (!url) throw new Error("APPS_DB_ADMIN_URL is not set");
  if (!_adminSql) {
    _adminSql = postgres(url, {
      max: Number(process.env.PG_POOL_MAX ?? "1"),
      idle_timeout: Number(process.env.PG_IDLE_TIMEOUT ?? "20"),
      connect_timeout: Number(process.env.PG_CONNECT_TIMEOUT ?? "10"),
      prepare: false,
      onnotice: logPgNotice,
    });
  }
  const sql = _adminSql;
  return async (statement: string) => {
    await sql.unsafe(statement).catch((err) => { throw withoutStatementContext(err); });
  };
}

/** Read APPS_DB_ADMIN_URL; empty → undefined (data_app deploy will fail loudly). */
export function readAppsAdminUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = env.APPS_DB_ADMIN_URL?.trim();
  return url || undefined;
}

/** Read APPS_DB_APP_URL; empty → undefined. */
export function readAppsAppUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = env.APPS_DB_APP_URL?.trim();
  return url || undefined;
}

const COMPOSE_INTERNAL_DB_HOSTS = new Set(["db", "supabase-db", "localhost", "127.0.0.1"]);

/** True when the URL names a Postgres host that only resolves on the compose network. */
export function isComposeInternalDbHost(url: string): boolean {
  try {
    return COMPOSE_INTERNAL_DB_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Copy protocol/host/port from `hostSource` onto `target`, keeping path/credentials/query. */
export function withDbHost(target: string, hostSource: string): string {
  const t = new URL(target);
  const h = new URL(hostSource);
  t.protocol = h.protocol;
  t.hostname = h.hostname;
  t.port = h.port;
  return t.toString();
}

/**
 * Connection string written into a deployed app's FC env.
 *
 * Provisioning uses {@link APPS_DB_ADMIN_URL} (often `@db` on self-host). The
 * function itself runs on external FC and must reach Postgres via
 * {@link APPS_DB_APP_URL} when the admin URL is compose-internal.
 */
export function resolveAppConnectionString(
  connectionString: string,
  appsAdminUrl: string,
  appsAppUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const appUrl = appsAppUrl ?? readAppsAppUrl(env);
  if (appUrl) return withDbHost(connectionString, appUrl);
  if (isComposeInternalDbHost(appsAdminUrl)) {
    throw new Error(
      "APPS_DB_APP_URL is required: deployed apps run on external Function Compute and cannot reach the compose-internal Postgres host from APPS_DB_ADMIN_URL",
    );
  }
  return connectionString;
}
