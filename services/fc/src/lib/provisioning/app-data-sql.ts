import postgres from "postgres";
import { ApiError } from "../http-utils.js";
import { appRoleName, appSchemaName, orgDatabaseName } from "./pg-name.js";
import { withDatabaseName } from "./app-postgres.js";
import type { AppDataTarget } from "./app-data-db.js";
import type { AppDataSqlInput, AppDataSqlResult } from "./app-data-sql-contract.js";
import {
  compileWorkbenchSelect, quoteWorkbenchIdent, workbenchSqlRejected, WORKBENCH_TYPES,
} from "./app-data-sql-select.js";

const MAX_ROWS = 200;
const MAX_RESULT_BYTES = 512 * 1024;
const MAX_COLUMNS = 128;
const MAX_CELL_CHARS = 4096;
const MAX_INLINE_JSONB_BYTES = 16 * 1024;
const MAX_INLINE_BINARY_BYTES = (MAX_CELL_CHARS - 2) / 2;
type Select = Awaited<ReturnType<typeof compileWorkbenchSelect>>;

export function workbenchReaderRole(appId: string): string {
  return appRoleName(appId).replace(/^app_/, "app_sql_");
}

export function workbenchUnavailable(): ApiError {
  return new ApiError(503, "app_sql_unavailable", "the SQL workbench is not configured for this app");
}

function cancelled(): ApiError {
  return new ApiError(409, "query_cancelled", "the query was cancelled");
}

function resultTooLarge(): ApiError {
  return new ApiError(422, "query_result_too_large", "the result exceeds the workbench size limit");
}

function connection(url: string | URL, statementTimeout: number) {
  return postgres(String(url), {
    max: 1,
    connect_timeout: 2,
    idle_timeout: 3,
    prepare: false,
    fetch_types: false,
    onnotice: () => {},
    // User literals reach this connection as PostgreSQL input text. The
    // driver's default serializers expect JavaScript booleans, Dates, Buffers,
    // and JSON values even when the server inferred those parameter types.
    types: {
      inputBoolean: { to: 16, from: [16], serialize: String, parse: value => value === "t" },
      inputBytes: { to: 17, from: [17], serialize: String, parse: String },
      inputDate: { to: 1184, from: [1082, 1114, 1184], serialize: String, parse: String },
      inputJson: {
        to: 114, from: [114, 3802],
        serialize: value => typeof value === "string" ? value : JSON.stringify(value),
        parse: JSON.parse,
      },
    },
    connection: {
      application_name: "teamclu-app-sql-workbench",
      search_path: "pg_catalog",
      statement_timeout: statementTimeout,
      lock_timeout: 500,
      idle_in_transaction_session_timeout: 10_000,
      work_mem: "4MB",
      max_parallel_workers_per_gather: 0,
      jit: "off",
      standard_conforming_strings: "on",
      row_security: "on",
    },
  });
}

function readerUrl(guardUrl: string, role: string, password: string): URL {
  const url = new URL(guardUrl);
  // Reuse the infrastructure endpoint and its TLS mode, with no administrator
  // identity or session options on the user-query connection.
  for (const key of [...url.searchParams.keys()]) {
    if (key !== "sslmode" && key !== "sslrootcert") url.searchParams.delete(key);
  }
  url.username = role;
  url.password = encodeURIComponent(password);
  return url;
}

function checkAborted(signal: AbortSignal) {
  if (signal.aborted) throw cancelled();
}

type DriverCancel = { canceller?: ((query: unknown) => Promise<void>) | null };

// postgres.js 3.4.10's public cancel() discards the cancel transport promise.
// Take the same one-shot callback so its rejection can be handled. The
// transaction timeout still bounds the operation if the cancel transport fails.
export async function cancelWorkbenchQuery(query: DriverCancel): Promise<void> {
  const cancel = query.canceller;
  query.canceller = null;
  try {
    await cancel?.(query);
  } catch {
    // The executing connection stays reserved until the statement settles.
  }
}

async function cancellable<T>(
  query: { execute(): PromiseLike<unknown> },
  result: PromiseLike<T>,
  signal: AbortSignal,
): Promise<T> {
  checkAborted(signal);
  const driverQuery = query as DriverCancel;
  if (typeof driverQuery.canceller !== "function") throw workbenchUnavailable();
  // One non-pooled workbench connection per operation. Don't send another query
  // on it after cancellation. A late cancellation therefore cannot hit another job.
  const cancel = () => { void cancelWorkbenchQuery(driverQuery); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    query.execute();
    const value = await result;
    checkAborted(signal);
    return value;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function verifyReader(tx: postgres.TransactionSql, database: string, schema: string, role: string, signal: AbortSignal) {
  const query = tx<{ ok: boolean }[]>`
    select current_database() = ${database} and current_user = ${role} and session_user = ${role}
      and current_setting('server_version_num')::integer between 170000 and 179999
      and current_setting('transaction_read_only') = 'on'
      and current_setting('log_statement') = 'none'
      and current_setting('log_duration') = 'off'
      and current_setting('log_min_duration_statement') = '-1'
      and current_setting('log_min_duration_sample') = '-1'
      and current_setting('log_transaction_sample_rate') = '0'
      and current_setting('log_min_error_statement') = 'panic'
      and current_setting('log_min_messages') = 'panic'
      and current_setting('log_lock_waits') = 'off'
      and coalesce(nullif(current_setting('auto_explain.log_min_duration', true), ''), '-1') = '-1'
      and coalesce(nullif(current_setting('pgaudit.log', true), ''), 'none') = 'none'
      and coalesce(current_setting('pgaudit.role', true), '') = ''
      and coalesce(nullif(current_setting('pg_stat_statements.track', true), ''), 'none') = 'none'
      and case when current_setting('temp_file_limit') = '-1' then false
        else pg_size_bytes(current_setting('temp_file_limit')) <= 64 * 1024 * 1024 end
      and exists (
        select 1 from pg_roles r where r.rolname = current_user and r.rolcanlogin and not r.rolsuper
          and not r.rolinherit and not r.rolcreatedb and not r.rolcreaterole and not r.rolreplication
          and not r.rolbypassrls and r.rolconnlimit between 1 and 2
          and not exists (select 1 from pg_auth_members m where m.member = r.oid)
      )
      and not has_database_privilege(current_database(), 'CREATE')
      and exists (select 1 from pg_namespace n where n.nspname = ${schema} and has_schema_privilege(n.oid, 'USAGE'))
      and not exists (
        select 1 from pg_namespace n
        where n.nspname <> 'information_schema' and left(n.nspname, 3) <> 'pg_'
          and (has_schema_privilege(n.oid, 'CREATE') or
            (n.nspname <> ${schema} and left(n.nspname, 4) = 'app_' and has_schema_privilege(n.oid, 'USAGE')))
      )
      and not exists (
        select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname <> 'information_schema' and left(n.nspname, 3) <> 'pg_'
          and c.relkind in ('r', 'p', 'f', 'v', 'm', 'S') and (
            c.relowner = (select oid from pg_roles where rolname = current_user)
            or (c.relkind = 'S' and has_sequence_privilege(c.oid, 'USAGE, SELECT, UPDATE'))
            or (c.relkind <> 'S' and (
              has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN, SELECT WITH GRANT OPTION')
              or has_any_column_privilege(c.oid, 'INSERT, UPDATE, REFERENCES, SELECT WITH GRANT OPTION')
              or (n.nspname <> ${schema} and has_any_column_privilege(c.oid, 'SELECT'))
            ))
          )
      ) as ok`;
  const [verified] = await cancellable(query, query, signal);
  if (verified?.ok !== true) throw workbenchUnavailable();
}

async function lockTables(guard: postgres.TransactionSql, schema: string, tables: string[], signal: AbortSignal) {
  if (!tables.length) return;
  const lookup = guard<{ relname: string }[]>`
    select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = ${schema} and c.relkind = 'r' and c.relname::text in (select jsonb_array_elements_text(${guard.json(tables)}))`;
  const rows = await cancellable(lookup, lookup, signal);
  if (rows.length !== tables.length) throw workbenchSqlRejected();
  // Serialize index/policy DDL while the reader validates and plans. This lock
  // permits ordinary reads and writes. The guard sees only catalog-resolved
  // identifiers from this app, never the user's SQL or literal values.
  for (const table of rows.map(row => row.relname).sort()) {
    const lock = guard.unsafe(`lock table only ${quoteWorkbenchIdent(schema)}.${quoteWorkbenchIdent(table)} in share update exclusive mode`);
    await cancellable(lock, lock, signal);
  }
}

async function verifyTables(tx: postgres.TransactionSql, schema: string, select: Select, signal: AbortSignal) {
  const query = tx<{ relname: string; columns: string[] }[]>`
    select c.relname, coalesce(
      (select json_agg(a.attname) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped),
      '[]'::json
    ) as columns from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = ${schema} and c.relname::text in (select jsonb_array_elements_text(${tx.json(select.tables)}))
      and c.relkind = 'r' and c.relpersistence in ('p', 'u') and not c.relispartition
      and not c.relrowsecurity and not c.relhasrules
      and c.relam = (select oid from pg_am where amname = 'heap')
      and has_table_privilege(c.oid, 'SELECT')
      and not exists (
        select 1 from pg_attribute a left join pg_collation co on co.oid = a.attcollation
        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
          and (a.atttypid not in (select v::oid from jsonb_array_elements_text(${tx.json([...WORKBENCH_TYPES.keys()])}) v) or
            (co.oid is not null and co.collnamespace <> 'pg_catalog'::regnamespace))
      )
      and not exists (
        select 1 from pg_index i join pg_class ic on ic.oid = i.indexrelid
        where i.indrelid = c.oid and (
          i.indexprs is not null or i.indpred is not null
          or not exists (select 1 from pg_am am where am.oid = ic.relam and am.oid < 16384)
          or exists (
            select 1 from pg_opclass oc where oc.oid = any(i.indclass) and oc.oid >= 16384
          ) or exists (
            select 1 from pg_collation co where co.oid = any(i.indcollation) and co.collnamespace <> 'pg_catalog'::regnamespace
          )
        )
      )
      and not exists (select 1 from pg_statistic_ext s where s.stxrelid = c.oid and s.stxexprs is not null)`;
  const safe: { relname: string; columns: string[] }[] = select.tables.length
    ? await cancellable(query, query, signal)
    : [];
  if (safe.length !== select.tables.length) throw workbenchSqlRejected();
  const columns = new Map(safe.map(table => [table.relname, new Set(table.columns)] as const));
  const unqualified = new Set(safe.flatMap(table => table.columns));
  for (const { qualifier, name, outputName } of select.references) {
    if (outputName) continue;
    if (qualifier !== undefined) {
      const source = select.sources.get(qualifier);
      if (!source || (name && !columns.get(source)?.has(name))) throw workbenchSqlRejected();
    } else if (select.sources.has(name) || !unqualified.has(name)) {
      // Whole-row expressions can resolve app-defined composite casts even
      // when the final type is a built-in scalar.
      throw workbenchSqlRejected();
    }
  }
}

async function estimate(tx: postgres.TransactionSql, select: Select, signal: AbortSignal, elapsedMs: () => number) {
  const query = tx.unsafe<{ "QUERY PLAN": unknown[] }[]>(`explain (format json, analyze false) ${select.text}`, select.params);
  const [row] = await cancellable(query, query, signal);
  const plan = row?.["QUERY PLAN"];
  if (!Array.isArray(plan) || Buffer.byteLength(JSON.stringify(plan)) > MAX_RESULT_BYTES - 1024) throw resultTooLarge();
  return { mode: "estimate" as const, plan, elapsedMs: elapsedMs() };
}

async function readGrid(
  tx: postgres.TransactionSql, select: Select, signal: AbortSignal, elapsedMs: () => number,
  closeCursor: postgres.Sql["CLOSE"],
) {
  const describe = tx.unsafe(select.text, select.params);
  const { columns: fields } = await cancellable(describe, describe.describe(), signal);
  if (!fields?.length || fields.some(field => !WORKBENCH_TYPES.has(field.type))) throw workbenchSqlRejected();
  if (fields.length > MAX_COLUMNS) throw resultTooLarge();
  const columns = fields.map(field => field.name);
  const aliases = fields.map((_, index) => `wb_col_${index}`);
  const cells = fields.map(({ type }, index) => {
    const alias = aliases[index];
    if (type === 17) { // Bytea is clipped before hex encoding can double its size.
      return {
        text: `'\\x' || encode(substr(${alias}, 1, ${MAX_INLINE_BINARY_BYTES}), 'hex')`,
        clipped: `octet_length(${alias}) > ${MAX_INLINE_BINARY_BYTES}`,
      };
    }
    const clipped = `length(substr(${alias}::text, 1, ${MAX_CELL_CHARS + 1})) > ${MAX_CELL_CHARS}`;
    const text = `substr(${alias}::text, 1, ${MAX_CELL_CHARS})`;
    if (type === 3802) {
      // Avoid serializing a large binary JSON value merely to render a preview.
      const oversized = `pg_column_size(${alias}) > ${MAX_INLINE_JSONB_BYTES}`;
      return { text: `case when ${oversized} then '…' else ${text} end`, clipped: `case when ${oversized} then true else ${clipped} end` };
    }
    return { text, clipped };
  });
  const projection = cells.map(cell => cell.text).join(", ");
  const clipped = cells.map(cell => `coalesce(${cell.clipped}, false)`).join(" or ");
  const query = tx.unsafe(
    `select ${projection}, (${clipped}) from (${select.text}) as wb_result(${aliases.join(", ")}) limit ${MAX_ROWS + 1}`,
    select.params,
  ).values();
  const rows: (string | null)[][] = [];
  let bytes = Buffer.byteLength(JSON.stringify(columns)) + 1024;
  let truncated = false;
  const cursor = query.cursor(1, (chunk) => {
    for (const source of chunk) {
      const row = source.slice(0, -1) as (string | null)[];
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (rows.length >= MAX_ROWS || bytes > MAX_RESULT_BYTES) {
        truncated = true;
        return closeCursor;
      }
      if (source.at(-1) === true) truncated = true;
      rows.push(row);
    }
  });
  await cancellable(query, cursor, signal);
  return { mode: "query" as const, columns, rows, truncated, elapsedMs: elapsedMs() };
}

export async function executeWorkbenchSql(
  adminUrl: string, target: AppDataTarget, password: string, input: AppDataSqlInput, signal: AbortSignal,
): Promise<AppDataSqlResult> {
  const start = performance.now();
  const elapsedMs = () => Math.round(performance.now() - start);
  const database = orgDatabaseName(target.orgId);
  const schema = appSchemaName(target.slug, target.appId);
  const role = workbenchReaderRole(target.appId);
  const select = await compileWorkbenchSelect(input.sql, schema);
  checkAborted(signal);
  const timeout = input.mode === "estimate" ? 2000 : 5000;
  const guardUrl = withDatabaseName(adminUrl, database);
  const reader = connection(readerUrl(guardUrl, role, password), timeout);
  const guard = select.tables.length ? connection(guardUrl, timeout) : null;
  try {
    const read = () => reader.begin("read only", async (tx) => {
      checkAborted(signal);
      await tx.unsafe(`set local transaction_timeout = ${timeout}`);
      await verifyReader(tx, database, schema, role, signal);
      await verifyTables(tx, schema, select, signal);
      checkAborted(signal);
      return input.mode === "estimate" ? estimate(tx, select, signal, elapsedMs) : readGrid(tx, select, signal, elapsedMs, reader.CLOSE);
    });
    if (!guard) return await read();
    return await guard.begin(async (tx) => {
      await tx.unsafe("set local search_path = pg_catalog");
      await lockTables(tx, schema, select.tables, signal);
      checkAborted(signal);
      return read();
    });
  } catch (error) {
    if (signal.aborted) throw cancelled();
    if (error instanceof ApiError) throw error;
    const code = (error as { code?: string })?.code;
    if (code === "57014" || code === "55P03" || code === "25P04") {
      throw new ApiError(504, "query_timeout", "the query exceeded the workbench time limit");
    }
    if (code && /^(08|28|3D)/.test(code)) throw workbenchUnavailable();
    if (code && /^[0-9A-Z]{5}$/.test(code)) throw new ApiError(422, "query_rejected", "the app database rejected the query");
    throw new ApiError(502, "app_data_query_failed", "the app database could not run the query");
  } finally {
    await Promise.all([reader.end({ timeout: 1 }), guard?.end({ timeout: 1 })]).catch(() => {});
  }
}
