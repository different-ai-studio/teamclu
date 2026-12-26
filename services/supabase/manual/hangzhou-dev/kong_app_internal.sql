-- Hangzhou Dev only. Verify instance identity out of band (database names may
-- repeat). One-time setup by DBA. No password in this file. For an existing
-- deployment use the preflight and kong migrations list, never reset/bootstrap.
do $$
declare
  actor name;
begin
  perform set_config('search_path', 'pg_catalog', true);
  perform set_config('lock_timeout', '3s', true);
  if current_database() <> 'teamclu_platform' or to_regnamespace('amux') is null
     or session_user <> 'teamclu_dev_dms_admin' or current_user <> session_user
     or pg_is_in_recovery() then
    raise exception 'expected Hangzhou dev platform database with amux';
  end if;
  -- Reject collisions, including previously created cluster-wide logins.
  create role kong_app_internal_runtime login noinherit;
  -- PG17 grants the creator ADMIN without SET or INHERIT. The temporary
  -- self-grant is transaction-local in effect and removed before commit.
  perform set_config('createrole_self_grant','set,inherit',true);
  create role kong_app_internal_migrator login noinherit;
  perform set_config('createrole_self_grant','',true);
  create schema kong_app_internal authorization kong_app_internal_migrator;
  revoke all on schema kong_app_internal from public;
  grant usage on schema kong_app_internal to kong_app_internal_runtime;
  grant connect on database teamclu_platform to kong_app_internal_runtime, kong_app_internal_migrator;
  alter role kong_app_internal_migrator in database teamclu_platform set search_path = kong_app_internal;
  alter role kong_app_internal_runtime in database teamclu_platform set search_path = kong_app_internal;

  -- Per-schema defaults cannot subtract global PUBLIC EXECUTE.
  alter default privileges for role kong_app_internal_migrator
    revoke execute on functions from public;
  alter default privileges for role kong_app_internal_migrator in schema kong_app_internal
    grant execute on functions to kong_app_internal_runtime;
  alter default privileges for role kong_app_internal_migrator in schema kong_app_internal
    grant select, insert, update, delete on tables to kong_app_internal_runtime;
  alter default privileges for role kong_app_internal_migrator in schema kong_app_internal
    grant usage on sequences to kong_app_internal_runtime;

  foreach actor in array array['kong_app_internal_runtime','kong_app_internal_migrator'] loop
    if has_database_privilege(actor, current_database(), 'CREATE')
      or exists (select from pg_auth_members where member = actor::regrole)
      or exists (select from pg_namespace n where
        (n.nspname in ('amux','auth','storage','vault','_selfhost') and has_schema_privilege(actor,n.oid,'USAGE'))
        or (n.nspname !~ '^pg_(toast_)?temp_' and has_schema_privilege(actor,n.oid,'CREATE')
            and not (actor='kong_app_internal_migrator' and n.nspname='kong_app_internal')))
      or exists (select from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where n.nspname='public' and p.prosecdef and has_schema_privilege(actor,n.oid,'USAGE')
          and has_function_privilege(actor,p.oid,'EXECUTE'))
    then
      raise exception 'unsafe effective privileges for %, review PUBLIC grants before provisioning', actor;
    end if;
  end loop;
  revoke kong_app_internal_migrator from teamclu_dev_dms_admin;
  -- RDS reports implicit DBA SET/USAGE even for existing logins without
  -- a membership edge. Always reject explicit SET/INHERIT or any other member.
  if exists (select from pg_auth_members
             where roleid in ('kong_app_internal_migrator'::regrole,'kong_app_internal_runtime'::regrole)
             and (member <> current_user::regrole or set_option or inherit_option)) then
    raise exception 'unexpected gateway role grant';
  end if;
  foreach actor in array array['kong_app_internal_runtime','kong_app_internal_migrator'] loop
    if pg_has_role(current_user,actor,'SET') or pg_has_role(current_user,actor,'USAGE') then
      if not (pg_has_role(current_user,'teamclu_platform_admin','SET')
              and pg_has_role(current_user,'teamclu_platform_admin','USAGE')
              and not exists (select from pg_auth_members
                              where member=current_user::regrole
                              and roleid='teamclu_platform_admin'::regrole)) then
        raise exception 'unexpected effective DBA role privileges';
      end if;
    end if;
  end loop;
end
$$;
