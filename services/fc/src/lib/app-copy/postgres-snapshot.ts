import { createHash } from "node:crypto";
import type postgres from "postgres";
import { ApiError } from "../http-utils.js";
import {
  CREATE_MIGRATION_LEDGER, LEDGER_TABLE, migrationChecksum, type AppMigration,
} from "../provisioning/app-migrations.js";
import {
  connectForProvisioning, ensureAppSchema, ensureOrgDatabaseExists, withDatabaseName,
} from "../provisioning/app-postgres.js";
import {
  APP_MIGRATION_ADVISORY_NAMESPACE, checkedPgNames, type PgResources,
} from "../provisioning/pg-name.js";
import { ident, inspectSchema, literal, type SchemaObject } from "./postgres-catalog.js";
import { unsupported, validateSchemaDdl } from "./postgres-ddl.js";

export interface CopyDatabaseApp { resources?: PgResources; appId: string; orgId: string; slug: string }
export interface SchemaSnapshot {
  objects: SchemaObject[];
  migrations: { name: string; checksum: string }[];
}
type Tx = postgres.TransactionSql;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TIMEOUT_MS = 15_000;
const TIMEOUT = `${TIMEOUT_MS}ms`;

function ownership(): never {
  throw new ApiError(409, "app_copy_schema_ownership", "The copy could not confirm database resource ownership.");
}
function changed(): never {
  throw new ApiError(409, "app_copy_schema_changed", "The target database schema does not match the copy snapshot.");
}
function invalidBaseline(): never {
  throw new ApiError(409, "app_copy_migration_mismatch", "The migration baseline does not match the fixed Git revision.");
}
function names(app: CopyDatabaseApp) {
  if (!UUID.test(app.orgId) || !UUID.test(app.appId) || !app.slug) ownership();
  return checkedPgNames(app);
}
function marker(jobId: string) {
  if (!UUID.test(jobId)) ownership();
  return `teamclu-app-copy-v1:${jobId}`;
}

export function schemaSnapshotDigest(snapshot: SchemaSnapshot): string {
  return createHash("sha256").update(JSON.stringify([
    snapshot.objects.map(o => [o.kind, o.name, o.ddl]),
    snapshot.migrations.map(m => [m.name, m.checksum]),
  ])).digest("hex");
}

export function assertSourceSchema(snapshot: SchemaSnapshot | null, expected: string | null): void {
  if ((snapshot ? schemaSnapshotDigest(snapshot) : null) !== expected) {
    throw new ApiError(409, "app_copy_schema_changed", "Source schema or migration baseline changed after acceptance.");
  }
}

async function usingConnection<T>(url: string, signal: AbortSignal | undefined, fn: (db: ReturnType<typeof postgres>) => Promise<T>): Promise<T> {
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const db = connectForProvisioning(url);
  const close = () => { void db.end({ timeout: 0 }).catch(() => {}); };
  signal?.addEventListener("abort", close, {once:true});
  try {
    signal?.throwIfAborted();
    return await fn(db);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // postgres.js error messages and stack traces can contain the submitted
    // statement, catalog content or connection string.
    throw new ApiError(503, "app_copy_schema_unavailable", "The copy could not access or restore its database schema.");
  } finally {
    signal?.removeEventListener("abort", close);
    await db.end({timeout:0}).catch(() => {});
  }
}

async function configure(tx: Tx) {
  // All interpolated catalog string literals use standard SQL escaping.
  await tx`select set_config('statement_timeout', ${TIMEOUT}, true),
    case when current_setting('transaction_timeout', true) is not null
      then set_config('transaction_timeout', ${TIMEOUT}, true) end,
    set_config('lock_timeout', '3s', true),
    set_config('standard_conforming_strings', 'on', true), set_config('search_path', 'pg_catalog', true)`;
}
async function lock(tx: Tx, schema: string) {
  await tx`select pg_advisory_xact_lock(${APP_MIGRATION_ADVISORY_NAMESPACE}::integer, hashtext(${schema}))`;
}

async function metadata(tx: Tx, schema: string, role: string) {
  const [state] = await tx<{
    schemaExists: boolean; roleExists: boolean; schemaMarker: string|null;
    roleMarker: string|null; applicationUsage: boolean; publicUsage: boolean;
  }[]>`select exists(select from pg_namespace where nspname = ${schema}) as "schemaExists",
    exists(select from pg_roles where rolname = ${role}) as "roleExists",
    obj_description(to_regnamespace(${schema}),'pg_namespace') as "schemaMarker",
    shobj_description(to_regrole(${role}),'pg_authid') as "roleMarker",
    coalesce(has_schema_privilege(to_regrole(${role}),to_regnamespace(${schema}),'USAGE'),false) as "applicationUsage",
    exists(select from pg_namespace n cross join lateral aclexplode(n.nspacl) acl
      where n.nspname = ${schema} and acl.grantee = 0 and acl.privilege_type = 'USAGE') as "publicUsage"`;
  return state;
}
async function databasePresence(adminUrl: string, database: string, role: string, signal?: AbortSignal) {
  return usingConnection(adminUrl, signal, async db => {
    const [state] = await db<{ databaseExists: boolean; roleExists: boolean }[]>`
      select exists(select from pg_database where datname = ${database}) as "databaseExists",
        exists(select from pg_roles where rolname = ${role}) as "roleExists"`;
    if (!state.databaseExists && state.roleExists) ownership();
    return state.databaseExists;
  });
}

async function readBaseline(tx: Tx, schema: string, sourceRole?: string) {
  const table = `${ident(schema)}.${ident(LEDGER_TABLE)}`;
  const [kind] = await tx<{ kind: string; inherited: boolean; readable: boolean }[]>`select c.relkind as kind,
    exists(select from pg_inherits i where i.inhrelid = c.oid or i.inhparent = c.oid) as inherited,
    has_table_privilege(c.oid, 'SELECT') as readable
    from pg_class c where c.oid = to_regclass(${table})`;
  if (!kind) return [];
  if (kind.kind !== "r" || kind.inherited) invalidBaseline();
  const columns = await tx<{ name: string }[]>`
    select a.attname as name from pg_attribute a where a.attrelid = to_regclass(${table})
      and a.attnum > 0 and not a.attisdropped and a.atttypid = 'text'::regtype
      and a.attname in ('name','checksum')`;
  if (columns.length !== 2) invalidBaseline();
  // A previously copied App owns its ledger. Use an existing SET grant only
  // when the provisioner cannot read that source ledger directly.
  if (!kind.readable && sourceRole) await asApp(tx,schema,sourceRole);
  return [...await tx.unsafe<SchemaSnapshot["migrations"]>(
    `select name, checksum from only ${table} order by name collate "C" limit 501`,
  )];
}

export async function captureSchemaSnapshot(
  adminUrl: string, app: CopyDatabaseApp, migrations: readonly AppMigration[], signal?: AbortSignal,
): Promise<SchemaSnapshot | null> {
  const {schema, role, database} = names(app);
  if (!await databasePresence(adminUrl, database, role, signal)) return null;
  return usingConnection(withDatabaseName(adminUrl,database), signal, db =>
    db.begin("isolation level repeatable read read only", async tx => {
      await configure(tx);
      const state = await metadata(tx,schema,role);
      if (!state.schemaExists && !state.roleExists) return null;
      if (!state.schemaExists || !state.roleExists || !state.applicationUsage) ownership();
      if (state.publicUsage) unsupported("public access to the source schema");
      const baseline = await readBaseline(tx,schema,role);
      const locked = new Map(migrations.map(file => [file.name, migrationChecksum(file.sql)]));
      if (baseline.length > 500 || new Set(baseline.map(row => row.name)).size !== baseline.length
        || baseline.some(row => !/^[0-9a-f]{64}$/.test(row.checksum) || locked.get(row.name) !== row.checksum)) invalidBaseline();
      return {objects:await inspectSchema(tx,schema), migrations:baseline};
    }));
}

async function asApp(tx: Tx, schema: string, role: string) {
  await tx.unsafe(`set local role ${ident(role)}`);
  await tx`select set_config('search_path', ${ident(schema)}, true)`;
}
async function checkRestored(tx: Tx, schema: string, role: string, snapshot: SchemaSnapshot) {
  await asApp(tx,schema,role);
  const actual = {objects:await inspectSchema(tx,schema), migrations:await readBaseline(tx,schema)};
  if (schemaSnapshotDigest(actual) !== schemaSnapshotDigest(snapshot)) changed();
  for (const table of actual.objects.filter(o => o.kind === "table")) {
    const [result] = await tx.unsafe<{ occupied: boolean }[]>(
      `select exists (select 1 from only ${ident(schema)}.${ident(table.name)}) as occupied`,
    );
    if (result.occupied) changed();
  }
}

export async function restoreSchemaSnapshot(
  adminUrl: string, app: CopyDatabaseApp, jobId: string, snapshot: SchemaSnapshot, signal?: AbortSignal,
): Promise<void> {
  const {schema, role, database} = names(app);
  const tag = marker(jobId);
  signal?.throwIfAborted();
  await validateSchemaDdl(snapshot.objects);
  // CREATE DATABASE is not transactional. It is the shared org database and
  // is never dropped by a copy, including on failure.
  await usingConnection(adminUrl, signal, async db => {
    await db`select set_config('statement_timeout', ${TIMEOUT}, false)`;
    await ensureOrgDatabaseExists(adminUrl, app.orgId, () => db).catch(error => {
      if ((error as {code?: unknown})?.code !== "42P04") throw error;
    });
  });
  const url = withDatabaseName(adminUrl,database);
  await usingConnection(url, signal, db => db.begin(async tx => {
    await configure(tx);
    await lock(tx,schema);
    const state = await metadata(tx,schema,role);
    if (state.schemaExists || state.roleExists) {
      if (state.schemaMarker !== tag || state.roleMarker !== tag) ownership();
      await checkRestored(tx,schema,role,snapshot);
      return;
    }
    // Claim names with non-idempotent CREATE before the common provisioner.
    // A concurrent foreign resource must never receive permissions or a new
    // password. Ordinary deployment enables login with a fresh password later.
    await tx.unsafe(`create schema ${ident(schema)}`);
    const [{selfGrant}] = await tx<{selfGrant: string | null}[]>`
      select current_setting('createrole_self_grant', true) as "selfGrant"
    `;
    // PostgreSQL 16+ grants the creator ADMIN, but not SET, by default.
    // Grant SET for this new role only, without inheriting its privileges.
    if (selfGrant !== null) await tx`select set_config('createrole_self_grant', 'set', true)`;
    await tx.unsafe(`create role ${ident(role)} nologin`);
    if (selfGrant === null) {
      // Older versions have no separate SET membership option.
      await tx.unsafe(`grant ${ident(role)} to current_user`);
    } else {
      await tx`select set_config('createrole_self_grant', ${selfGrant}, true)`;
    }
    await ensureAppSchema(async ddl => { await tx.unsafe(ddl); }, {
      ...app,baseUrl:url,password:"",preserveExistingPassword:true,
    });
    await tx.unsafe(`comment on schema ${ident(schema)} is ${literal(tag)}`);
    await tx.unsafe(`comment on role ${ident(role)} is ${literal(tag)}`);
    await asApp(tx,schema,role);
    for (const item of snapshot.objects) {
      // Parameterized extended protocol will reject batches. Definitions are
      // synthesized from the validated catalog and execute as the target role.
      await tx.unsafe(item.ddl, [], {prepare:true});
    }
    await tx.unsafe(CREATE_MIGRATION_LEDGER);
    for (const m of snapshot.migrations) {
      await tx`insert into _teamclu_migrations (name,checksum) values (${m.name},${m.checksum})`;
    }
    await tx.unsafe("reset role");
    await checkRestored(tx,schema,role,snapshot);
  }));
}

export async function verifySchemaSnapshot(
  adminUrl: string, app: CopyDatabaseApp, jobId: string, snapshot: SchemaSnapshot, signal?: AbortSignal,
): Promise<void> {
  const {schema,role,database} = names(app);
  const tag = marker(jobId);
  await usingConnection(withDatabaseName(adminUrl,database), signal, db => db.begin("read only",async tx => {
    await configure(tx);
    await lock(tx,schema);
    const state = await metadata(tx,schema,role);
    if (state.schemaMarker !== tag || state.roleMarker !== tag) ownership();
    await checkRestored(tx,schema,role,snapshot);
  }));
}

export async function cleanupSchemaSnapshot(
  adminUrl: string, app: CopyDatabaseApp, jobId: string, signal?: AbortSignal,
): Promise<void> {
  const {schema,role,database} = names(app);
  const tag = marker(jobId);
  if (!await databasePresence(adminUrl,database,role,signal)) return;
  await usingConnection(withDatabaseName(adminUrl,database), signal, db => db.begin(async tx => {
    await configure(tx);
    await lock(tx,schema);
    const state = await metadata(tx,schema,role);
    if (!state.schemaExists && !state.roleExists) return;
    if (state.schemaMarker !== tag || state.roleMarker !== tag) ownership();
    const objects = await inspectSchema(tx,schema);
    const drop = async (kind: "view" | "table" | "sequence" | "enum", names: string[], ifExists = "") => {
      if (!names.length) return;
      await tx.unsafe(`drop ${kind === "enum" ? "type" : kind} ${ifExists} ${names.map(n => `${ident(schema)}.${ident(n)}`).join(", ")} restrict`);
    };
    const byKind = (kind: SchemaObject["kind"]) => objects.filter(o => o.kind === kind).map(o => o.name);
    await drop("view",byKind("view"));
    await drop("table",[...byKind("table"),LEDGER_TABLE]);
    await drop("sequence",byKind("sequence"),"if exists");
    await drop("enum",byKind("enum"));
    // The provisioner sets default privileges for the app on the schema.
    await tx.unsafe(`alter default privileges in schema ${ident(schema)} revoke all on tables from ${ident(role)}`);
    await tx.unsafe(`alter default privileges in schema ${ident(schema)} revoke all on sequences from ${ident(role)}`);
    await tx.unsafe(`drop schema ${ident(schema)} restrict`);
    await tx.unsafe(`drop role ${ident(role)}`);
  }));
}
