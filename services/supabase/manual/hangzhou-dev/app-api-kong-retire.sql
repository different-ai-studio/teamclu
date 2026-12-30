-- Hangzhou Dev only. Run after verified infrastructure removal, installation
-- of app-api-kong-lifecycle.sql and independent ACL checks. Never auto-apply.
do $retire$
declare
  gateway constant uuid := '84e6a790-f9ff-47e5-926b-a7c977bd0b37';
  e amux.app_api_environments;
begin
  if current_database()<>'teamclu_platform' or current_user<>'teamclu_migration_owner'
     or (select count(*) from pg_roles where rolname in
        ('kong_app_internal_runtime','kong_app_internal_migrator','teamclu_app_api_key_writer')
        and not rolcanlogin)<>3 then
    raise exception 'unexpected target or legacy login state';
  end if;
  select * into strict e from amux.app_api_environments where id=gateway for update;
  if e.generation<>190 or e.applied_generation<>190
     or (select count(*) from amux.app_api_stage_one_routes where environment_id=gateway)<>4
     or not exists(select from pg_trigger where tgrelid='amux.app_api_environments'::regclass
                   and tgname='guard_kong_retirement' and tgenabled in ('O','A')) then
    raise exception 'unexpected gateway inventory or missing retirement guard';
  end if;
  if e.kong_retired_at is null then
    update amux.app_api_environments set kong_retired_at=clock_timestamp() where id=gateway;
  end if;
end $retire$;
