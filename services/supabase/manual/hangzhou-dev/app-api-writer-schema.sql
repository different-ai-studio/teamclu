-- DMS only, Hangzhou dev Platform. Run before the first registry migration.
-- Execute as a single statement. Do not adopt a pre-existing schema.
-- Before migration only, if the release is canceled and the namespace is
-- still empty, the DBA may roll back with DROP SCHEMA app_api_writer RESTRICT.
do $$
begin
 if current_database()<>'teamclu_platform' or current_user<>'teamclu_dev_dms_admin'
   or session_user<>current_user or pg_is_in_recovery() then
  raise exception 'unexpected dev database identity';
 end if;
 create schema app_api_writer authorization teamclu_platform_admin;
 set local role teamclu_platform_admin;
 revoke all on schema app_api_writer from public,anon,authenticated,service_role;
 if not exists(select from pg_namespace where nspname='app_api_writer'
    and nspowner='teamclu_platform_admin'::regrole)
   or has_schema_privilege('public','app_api_writer','USAGE,CREATE') then
  raise exception 'unexpected writer schema permissions';
 end if;
 reset role;
end $$;
