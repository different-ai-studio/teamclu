import { workbenchRolePredicate } from "./app-sql-reader-catalog.js";
import type postgres from "postgres";
import { ApiError } from "../http-utils.js";
import { appSqlWorkbenchConfig, automaticWorkbenchPassword } from "./app-sql-reader-config.js";
import { provisionWorkbenchReader, scramVerifier } from "./app-sql-reader-provision.js";
import { appConnectionString, probeAppLogin, connectForProvisioning, readAppsAdminUrl, withDatabaseName } from "./app-postgres.js";
import { APP_MIGRATION_ADVISORY_NAMESPACE, checkedPgNames, checkPgAdmin, pgEndpoints } from "./pg-name.js";

type Target = Parameters<typeof checkedPgNames>[0];
type Names = ReturnType<typeof checkedPgNames>;

function conflict(): never {
  throw new ApiError(409, "app_database_retirement_conflict", "Cannot verify the Application database role or its ownership.");
}

async function transactionLocks(tx: postgres.TransactionSql, names: Names) {
  await tx.unsafe("set local search_path = pg_catalog");
  await tx.unsafe("set local lock_timeout = '3s'");
  await tx.unsafe("set local statement_timeout = '10s'");
  // Same order as Reader provisioning.
  await tx`select pg_advisory_xact_lock(hashtextextended(${names.reader}, 0))`;
  await tx`select pg_advisory_xact_lock(${APP_MIGRATION_ADVISORY_NAMESPACE}::integer, hashtext(${names.schema}))`;
}

async function verifyRoles(tx: postgres.TransactionSql, names: Names) {
  const roles = await tx<{ oid: number; name: string; privileged: boolean; login: boolean }[]>`
    select oid, rolname as name, rolcanlogin as login, (rolsuper or rolcreaterole or rolcreatedb or rolreplication
      or rolbypassrls or rolname = current_user) as privileged
    from pg_roles where rolname in (${names.role}, ${names.reader}) order by rolname`;
  if (!roles.length) return roles;

  const [check] = await tx`
    select exists(select from pg_namespace where nspname = ${names.schema}) as schema_exists,
      exists (
        select from pg_auth_members m join pg_roles r on r.oid = m.member
        where m.roleid in ${tx(roles.map(role => role.oid))}
          and r.rolname <> current_user and not r.rolsuper
      ) as unexpected_role_grant,
      exists (
        select from pg_shdepend d
        join pg_database db on db.datname = current_database()
        left join lateral pg_identify_object(case when d.dbid = db.oid then d.classid end, d.objid, d.objsubid) obj
          on d.dbid = db.oid
        where d.refclassid = 'pg_authid'::regclass
          and d.refobjid in ${tx(roles.map(role => role.oid))}
          and not case
            when d.dbid = 0 then d.classid = 'pg_database'::regclass and d.objid = db.oid and d.deptype = 'a'
            when d.dbid <> db.oid then false
            when d.classid = 'pg_default_acl'::regclass then exists (
              select from pg_default_acl a where a.oid = d.objid
                and (a.defaclnamespace = to_regnamespace(${names.schema})
                  or (a.defaclnamespace = 0 and a.defaclrole = d.refobjid))
            )
            when d.classid = 'pg_namespace'::regclass then d.objid = to_regnamespace(${names.schema})
            else obj.schema is not distinct from ${names.schema}
          end
      ) as foreign_dependency`;
  if (!check.schema_exists || check.foreign_dependency || check.unexpected_role_grant || roles.some(role => role.privileged)) conflict();
  return roles;
}

/** Drop App login roles while preserving their schema and objects. */
export async function retireAppDatabaseRoles(target: Target, env: NodeJS.ProcessEnv) {
  const adminUrl = readAppsAdminUrl(env);
  const unavailable = () => new ApiError(503, "app_database_retirement_unavailable", "Cannot complete Application database role cleanup. Retry deletion.");
  if (!adminUrl) throw unavailable();

  try {
    const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if (!uuid.test(target.appId) || !uuid.test(target.orgId)) conflict();
    const names = checkedPgNames(target);
    pgEndpoints(adminUrl);
    checkPgAdmin(target, adminUrl);
    const catalog = connectForProvisioning(adminUrl);
    try {
      const [state] = await catalog`
        select exists(select from pg_catalog.pg_roles where rolname in (${names.role}, ${names.reader})) as roles_exist,
               exists(select from pg_catalog.pg_database where datname = ${names.database}) as database_exists`;
      if (!state.roles_exist) return;
      if (!state.database_exists) conflict();
    } finally {
      await catalog.end({ timeout: 1 });
    }

    const sql = connectForProvisioning(withDatabaseName(adminUrl, names.database));
    try {
      // Commit NOLOGIN before draining connections so the runtime cannot reconnect.
      const blocked = await sql.begin(async tx => {
        await transactionLocks(tx, names);
        const roles = await verifyRoles(tx, names);
        for (const role of roles) await tx`alter role ${tx(role.name)} nologin password null`;
        return roles;
      });

      await sql.begin(async tx => {
        await transactionLocks(tx, names);
        const candidates = await verifyRoles(tx, names);
        for (const role of candidates) {
          if (role.login || !blocked.some(previous => previous.oid === role.oid && previous.name === role.name)) conflict();
          // Signal as the role itself. An App provisioner may have SET membership
          // without inherited privileges or the cluster-wide pg_signal_backend grant.
          await tx`set local role ${tx(role.name)}`;
          const terminatedBackends = await tx`
            select pg_terminate_backend(pid, 1000) as exited
            from pg_stat_activity where usesysid = ${role.oid} and pid <> pg_backend_pid()`;
          await tx`reset role`;
          if (terminatedBackends.some(backend => !backend.exited)) throw unavailable();
        }

        // An open transaction could have committed DDL while we drained it.
        const roles = await verifyRoles(tx, names);
        if (!roles.length) return;
        const [ownership] = await tx`
          select exists (
            select from pg_shdepend
            where refclassid = 'pg_authid'::regclass
              and refobjid in ${tx(roles.map(role => role.oid))}
              and deptype = 'o' and classid <> 'pg_default_acl'::regclass
          ) as has_objects`;
        const [{ hasSelfGrant }] = await tx`
          select current_setting('createrole_self_grant', true) is not null as "hasSelfGrant"`;
        const owner = "archive_" + names.role;
        if (ownership.has_objects) {
          // A SECURITY DEFINER routine must not acquire the provisioner's
          // cluster privileges simply because we preserve its ownership.
          if (hasSelfGrant) await tx`select set_config('createrole_self_grant', 'set,inherit', true)`;
          await tx`create role ${tx(owner)} nologin noinherit`;
          if (!hasSelfGrant) await tx`grant ${tx(owner)} to current_user`;
        }
        for (const role of roles) {
          const [{ inherited }] = await tx`select pg_has_role(${role.oid}::oid, 'USAGE') as inherited`;
          // REASSIGN/DROP OWNED require inherited privileges. Copy can leave a
          // SET-only membership. The extra grant vanishes with DROP ROLE.
          if (!inherited && hasSelfGrant) await tx`grant ${tx(role.name)} to current_user with inherit true`;
          if (ownership.has_objects) await tx`reassign owned by ${tx(role.name)} to ${tx(owner)}`;
          // Only grants and default ACLs remain after ownership transfer.
          await tx`drop owned by ${tx(role.name)} restrict`;
          await tx`drop role ${tx(role.name)}`;
        }
      });
    } finally {
      await sql.end({ timeout: 1 });
    }
  } catch (error) {
    // Cleanup can be replayed after a lost response. Keep bindings until it succeeds.
    if (error instanceof ApiError) throw error;
    throw unavailable();
  }
}

// A marker is consumed exactly once. An unrelated NOLOGIN (manual suspension,
// Copy bootstrap, or a stale uninstall) never authorizes role activation.
async function changeEnvironmentLogin(target: Target, env: NodeJS.ProcessEnv, operation: string | null, password?: string) {
  const admin = readAppsAdminUrl(env);
  const pin = target.resources?.databasePin;
  if (!admin || !pin || (operation !== null && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(operation))
    || (password !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(password))) conflict();
  const names = checkedPgNames(target);
  checkPgAdmin(target, admin);
  if (pin.instance !== env.APPS_RDS_INSTANCE_ID || pin.database !== names.database || pin.schema !== names.schema ||
    pin.role !== names.role || pin.reader !== names.reader) conflict();
  const marker = "teamclu-offline:" + operation + ":";
  const active = "teamclu-active:" + operation + ":";
  const config = appSqlWorkbenchConfig(env);
  const reader = target.resources?.readerRevision ? automaticWorkbenchPassword(config, target) : undefined;
  const sql = connectForProvisioning(withDatabaseName(admin, names.database));
  try {
    const blocked = await sql.begin(async tx => {
      await transactionLocks(tx, names);
      const roles = await verifyRoles(tx, names);
      if (!roles.some(r => r.name === names.role)) conflict();
      if (password === undefined) {
        // Check before accepting the uninstall and again under the same
        // advisory locks as the DDL. Never take over a manual reader.
        const existing = roles.find(r => r.name === names.reader);
        if (existing) {
          const [row] = await tx`select shobj_description(r.oid,'pg_authid') as tag,
            (${workbenchRolePredicate(tx)}) as scoped from pg_roles r where r.oid=${existing.oid}`;
          const expected = "teamclu-app-sql-v1:" + target.orgId;
          if (!automaticWorkbenchPassword(config, target) || (existing.login
            ? !row?.scoped || row.tag !== expected
            : !operation || row?.tag !== marker + expected)) conflict();
        }
        if (operation === null) {
          if (!roles.every(role => role.login)) conflict();
          return roles;
        }
      }
      if (password !== undefined && roles.every(r => r.login)) {
        // Lost ACK after the DB transaction. Never alter a subsequent login.
        const [row] = await tx`select shobj_description(oid,'pg_authid') as tag from pg_roles where rolname=${names.role}`;
        if (!row.tag?.startsWith(active)) conflict();
        return roles;
      }
      for (const role of roles) {
        const [{ tag }] = await tx`select shobj_description(${role.oid}::oid, 'pg_authid') as tag`;
        const original = tag ?? "";
        if (password === undefined) {
          if (!role.login) {
            if (!original.startsWith(marker)) conflict();
            continue;
          }
          if (original.startsWith("teamclu-offline:")) conflict();
          await tx`alter role ${tx(role.name)} nologin password null`;
        } else {
          if (role.login || !original.startsWith(marker)) conflict();
          if (role.name === names.role) await tx.unsafe(`alter role ${names.role} login password '${await scramVerifier(password)}'`);
          else {
            if (!reader || original.slice(marker.length) !== "teamclu-app-sql-v1:" + target.orgId) conflict();
            await tx.unsafe(`alter role ${names.reader} login password '${await scramVerifier(reader)}'`);
          }
        }
        const comment = password === undefined ? marker + original.replace(/^teamclu-active:[0-9a-f-]{36}:/, "")
          : (role.name === names.role ? active : "") + original.slice(marker.length) || null;
        const [statement] = await tx`select format('comment on role %I is %L',${role.name}::text,${comment}::text) as ddl`;
        await tx.unsafe(statement.ddl);
      }
      if (password !== undefined && reader) await provisionWorkbenchReader(tx, target, reader);
      return roles;
    });
    if (operation === null) return;
    if (password !== undefined) {
      await probeAppLogin(appConnectionString(withDatabaseName(admin, names.database), names.role, names.schema, password), names);
      return;
    }
    // NOLOGIN must commit before we drain. Recheck role OIDs under the
    // provisioning locks after the commit and before signalling backends.
    await sql.begin(async tx => {
      await transactionLocks(tx, names);
      const current = await verifyRoles(tx, names);
      if (current.length !== blocked.length) conflict();
      for (const role of current) {
        if (role.login || !blocked.some(b => b.oid === role.oid && b.name === role.name)) conflict();
        await tx`set local role ${tx(role.name)}`;
        const stopped = await tx`select pg_terminate_backend(pid,1000) as done
          from pg_stat_activity where usesysid=${role.oid} and pid<>pg_backend_pid()`;
        await tx`reset role`;
        if (stopped.some(row => !row.done)) conflict();
      }
    });
  } catch {
    // PostgreSQL diagnostics can contain the complete password statement.
    conflict();
  } finally { await sql.end({ timeout: 1 }); }
}

export function checkEnvironmentSuspension(target: Target, env: NodeJS.ProcessEnv) {
  return changeEnvironmentLogin(target, env, null);
}

export function suspendEnvironmentRoles(target: Target, env: NodeJS.ProcessEnv, operation: string) {
  return changeEnvironmentLogin(target, env, operation);
}

export function resumeEnvironmentRoles(target: Target, env: NodeJS.ProcessEnv, operation: string, password: string) {
  return changeEnvironmentLogin(target, env, operation, password);
}

/** Permanent B1 cleanup. Unlike A1 retirement this never assumes ownership
 * of a live login or moves objects to an archive role. RESTRICT rolls back
 * the transaction if a dependency was not included in this allocation. */
export async function purgeEnvironmentDatabase(target: Target, env: NodeJS.ProcessEnv, operation: string, verifyOnly = false) {
  const admin = readAppsAdminUrl(env);
  const pin = target.resources?.databasePin;
  if (!admin || !pin || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(operation)) conflict();
  const names = checkedPgNames(target);
  checkPgAdmin(target, admin);
  if (pin.instance !== env.APPS_RDS_INSTANCE_ID || pin.database !== names.database || pin.schema !== names.schema ||
    pin.role !== names.role || pin.reader !== names.reader) conflict();
  const sql = connectForProvisioning(withDatabaseName(admin, names.database));
  try {
    await sql.begin(async tx => {
      await transactionLocks(tx, names);
      const roles = await verifyRoles(tx, names);
      const [schema] = await tx`select nspowner=current_user::regrole as owned
        from pg_namespace where nspname=${names.schema}`;
      if (!roles.length && !schema) return;
      if (verifyOnly || !schema?.owned || !roles.some(r => r.name === names.role)) conflict();
      for (const role of roles) {
        const [row] = await tx`select shobj_description(oid,'pg_authid') as tag,
          exists(select from pg_stat_activity where usesysid=${role.oid}) as busy
          from pg_roles where oid=${role.oid}`;
        if (role.login || row.busy || !row.tag?.startsWith("teamclu-offline:" + operation + ":")) conflict();
      }
      for (const role of roles) {
        const [grant] = await tx`select pg_has_role(${role.oid}::oid,'USAGE') as inherited`;
        if (!grant.inherited) await tx`grant ${tx(role.name)} to current_user with inherit true`;
        await tx`drop owned by ${tx(role.name)} restrict`;
        await tx`drop role ${tx(role.name)}`;
      }
      await tx`drop schema ${tx(names.schema)} restrict`;
    });
  } catch { conflict(); } finally { await sql.end({ timeout: 1 }); }
}
