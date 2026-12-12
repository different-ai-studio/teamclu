import { createHash, createHmac, pbkdf2, randomBytes } from "node:crypto";
import { promisify } from "node:util";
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
const deriveScramKey = promisify(pbkdf2);

async function scramVerifier(password: string): Promise<string> {
  const salt = randomBytes(16);
  const iterations = 4096;
  const salted = await deriveScramKey(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest("base64");
  const serverKey = createHmac("sha256", salted).update("Server Key").digest("base64");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey}:${serverKey}`;
}

function readerGrantChanges(tx: postgres.TransactionSql, schema: string, appRole: string, reader: string) {
  return tx<{ name: string; appOwned: boolean; eligible: boolean }[]>`
    with acl as (
      select c.relname as name, pg_get_userbyid(c.relowner) = ${appRole} as "appOwned",
        (${workbenchTablePredicate(tx)}) as eligible,
        has_table_privilege(${reader}, c.oid, 'SELECT') as readable,
        exists (select from aclexplode(c.relacl) a where a.privilege_type = 'SELECT'
          and a.grantee = (select oid from pg_roles where rolname = ${reader})) as direct_select
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ${schema} and c.relkind in ('r', 'p', 'f', 'v', 'm')
    )
    select name, "appOwned", eligible from acl
    where (eligible and not readable) or (not eligible and direct_select)
    order by name`;
}

export async function provisionWorkbenchReader(
  tx: postgres.TransactionSql,
  target: WorkbenchReaderTarget,
  password: string,
): Promise<void> {
  const { orgId, appId, slug } = target;
  if (!UUID.test(orgId) || !UUID.test(appId) || !/^[A-Za-z0-9_-]{43}$/.test(password)) {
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
    if (existing && existing.scoped === false) throw new Error("SQL workbench reader is not a scoped login");
    if (existing && existing.marker !== marker) throw new Error("SQL workbench reader is already managed separately");
    if (!existing) {
      // The provisioning connection may have independent provider capture.
      // Send a verifier instead of the password, and suppress core SQL logs.
      const verifier = await scramVerifier(password);
      await tx.unsafe("set local log_min_messages = panic");
      await tx.unsafe(`create role ${ident(role)} login noinherit nosuperuser nocreatedb nocreaterole
        noreplication nobypassrls connection limit 2 password '${verifier}'`);
      await tx.unsafe(`comment on role ${ident(role)} is '${marker}'`);
    }
    await tx.unsafe(`alter role ${ident(role)} in database ${ident(database)} set log_min_messages = panic`);
    await tx.unsafe(`alter role ${ident(role)} in database ${ident(database)} set log_statement = none`);
    await tx.unsafe(`alter role ${ident(role)} in database ${ident(database)} set temp_file_limit = '64MB'`);
    await tx.unsafe(`grant usage on schema ${ident(schema)} to ${ident(role)}`);

    const changes = await readerGrantChanges(tx, schema, appRole, role);
    for (const { name, appOwned, eligible } of changes) {
      const table = `${ident(schema)}.${ident(name)}`;
      if (appOwned) await tx.unsafe(`set local role ${ident(appRole)}`);
      await tx.unsafe(eligible
        ? `grant select on table ${table} to ${ident(role)}`
        : `revoke select on table ${table} from ${ident(role)}`);
      if (appOwned) await tx.unsafe("reset role");
    }
    const [grants] = await tx<{ ok: boolean }[]>`
      select has_schema_privilege(${role}, ${schema}, 'USAGE') as ok`;
    if (!grants?.ok || (changes.length && (await readerGrantChanges(tx, schema, appRole, role)).length)) {
      throw new Error("SQL workbench reader grants could not be verified");
    }
  } catch (error) {
    // postgres.js errors can include the complete role statement. Only expose SQLSTATE.
    if (error instanceof Error && !("code" in error)) throw error;
    const code = (error as { code?: unknown })?.code;
    throw new Error(`SQL workbench reader provisioning failed (SQLSTATE ${typeof code === "string" && /^[A-Z0-9]{5}$/.test(code) ? code : "unknown"})`);
  }
}
