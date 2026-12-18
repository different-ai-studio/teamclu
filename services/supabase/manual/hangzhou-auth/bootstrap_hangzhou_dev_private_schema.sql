-- One-time schema provisioning. Run only on the separately verified
-- Hangzhou dev Platform primary, from its existing DBA session.
do $$
declare
  migration_login constant regrole := 'teamclu_platform_admin'::regrole;
  private_schema oid;
begin
  if current_database() <> 'teamclu_platform'
     or session_user <> 'teamclu_dev_dms_admin'
     or current_user <> session_user
     or pg_is_in_recovery() then
    raise exception 'unexpected Hangzhou dev target or DBA identity';
  end if;

  if not exists (
       select from pg_roles
        where oid = migration_login and rolcanlogin and not rolbypassrls and not rolsuper
     )
     or not exists (
       select from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'amux' and p.proname = 'ensure_joiner_identity'
          and p.pronargs = 2 and p.proargtypes[0] = 'uuid'::regtype
          and p.proargtypes[1] = 'uuid'::regtype
          and p.proowner = migration_login and p.prosecdef
     ) then
    raise exception 'unexpected Hangzhou dev migration identity or join helper';
  end if;

  select oid into private_schema from pg_namespace where nspname = 'teamclu_private';
  if private_schema is null then
    create schema teamclu_private authorization teamclu_platform_admin;
    select oid into strict private_schema from pg_namespace where nspname = 'teamclu_private';
  end if;

  if not exists (
    select from pg_namespace where oid = private_schema and nspowner = migration_login
  ) or exists (
    select from pg_namespace n cross join lateral aclexplode(n.nspacl) a
     where n.oid = private_schema and a.grantee <> migration_login
  ) or exists (
    select from pg_depend where refclassid = 'pg_namespace'::regclass
       and refobjid = private_schema and deptype = 'n'
  ) then
    raise exception 'teamclu_private must be empty and controlled only by the migration login';
  end if;
end
$$;
