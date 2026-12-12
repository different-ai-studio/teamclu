import type postgres from "postgres";
import { quoteWorkbenchIdent as ident } from "./app-data-sql-select.js";
import { workbenchRolePredicate, workbenchTablePredicate } from "./app-sql-reader-catalog.js";
import { APP_MIGRATION_ADVISORY_NAMESPACE, appRoleName, appSchemaName, orgDatabaseName, workbenchReaderRole } from "./pg-name.js";

export interface WorkbenchReaderTarget {
  orgId: string;
  appId: string;
  slug: string;
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export interface WorkbenchReaderProvision {
  password: string;
  existing: boolean;
}

export async function provisionWorkbenchReader(
  tx: postgres.TransactionSql,
  target: WorkbenchReaderTarget,
  provision: WorkbenchReaderProvision,
): Promise<void> {
  const { orgId, appId, slug } = target;
  const { password, existing: manual } = provision;
  if (!UUID.test(orgId) || !UUID.test(appId) || (!manual && !/^[A-Za-z0-9_-]{43}$/.test(password))) {
    throw new Error("invalid SQL workbench provisioning target");
  }
  const database = orgDatabaseName(orgId);
  const schema = appSchemaName(slug, appId);
  const role = workbenchReaderRole(appId);
  const appRole = appRoleName(appId);
  const marker = `teamclu-app-sql-v1:${orgId}`;

  try {
    await tx.unsafe("set local search_path = pg_catalog");
    await tx.unsafe("set local statement_timeout = '15s'");
    await tx.unsafe("set local lock_timeout = '3s'");
    await tx`select pg_advisory_xact_lock(hashtextextended(${role}, 0))`;
    await tx`select pg_advisory_xact_lock(${APP_MIGRATION_ADVISORY_NAMESPACE}::integer, hashtext(${schema}))`;
    const [context] = await tx<{ ok: boolean }[]>`
      select current_database() = ${database}
        and current_setting('server_version_num')::integer between 170000 and 179999
        and exists (select from pg_namespace where nspname = ${schema})
        and exists (select from pg_roles where rolname = ${appRole}) as ok`;
    if (!context?.ok) throw new Error("SQL workbench target App database is not provisioned");

    const [existing] = await tx<{ marker: string | null; scoped: boolean }[]>`
      select shobj_description(r.oid, 'pg_authid') as marker, (${workbenchRolePredicate(tx)}) as scoped
      from pg_roles r where r.rolname = ${role}`;
    if (manual && !existing) throw new Error("SQL workbench manual reader does not exist");
    if (existing && existing.scoped === false) throw new Error("SQL workbench reader is not a scoped login");
    if (!manual && existing && existing.marker !== marker) throw new Error("SQL workbench reader is already managed separately");
    if (!existing) {
      // Suppress logging of the generated password before sending CREATE ROLE.
      await tx.unsafe("set local log_min_messages = panic");
      await tx.unsafe(`create role ${ident(role)} login noinherit nosuperuser nocreatedb nocreaterole
        noreplication nobypassrls connection limit 2 password '${password}'`);
      await tx.unsafe(`comment on role ${ident(role)} is '${marker}'`);
    }
    if (!manual) {
      await tx.unsafe(`alter role ${ident(role)} in database ${ident(database)} set log_min_messages = panic`);
      await tx.unsafe(`alter role ${ident(role)} in database ${ident(database)} set log_statement = none`);
      await tx.unsafe(`alter role ${ident(role)} in database ${ident(database)} set temp_file_limit = '64MB'`);
    }
    await tx.unsafe(`grant usage on schema ${ident(schema)} to ${ident(role)}`);

    const tables = await tx<{ name: string; appOwned: boolean }[]>`
      select c.relname as name, pg_get_userbyid(c.relowner) = ${appRole} as "appOwned"
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ${schema}
        and ${workbenchTablePredicate(tx)}
        and not has_table_privilege(${role}, c.oid, 'SELECT')
      order by c.oid`;
    for (const { name, appOwned } of tables) {
      if (appOwned) await tx.unsafe(`set local role ${ident(appRole)}`);
      await tx.unsafe(`grant select on table ${ident(schema)}.${ident(name)} to ${ident(role)}`);
      if (appOwned) await tx.unsafe("reset role");
    }
    const [grants] = await tx<{ ok: boolean }[]>`
      select has_schema_privilege(${role}, ${schema}, 'USAGE') and not exists (
        select from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = ${schema} and c.relname::text in (select jsonb_array_elements_text(${tx.json(tables.map(t => t.name))}))
          and not has_table_privilege(${role}, c.oid, 'SELECT')
      ) as ok`;
    if (!grants?.ok) throw new Error("SQL workbench reader grants could not be verified");
  } catch (error) {
    // postgres.js errors can include the complete role statement. Only expose SQLSTATE.
    if (error instanceof Error && !("code" in error)) throw error;
    const code = (error as { code?: unknown })?.code;
    throw new Error(`SQL workbench reader provisioning failed (SQLSTATE ${typeof code === "string" && /^[A-Z0-9]{5}$/.test(code) ? code : "unknown"})`);
  }
}
