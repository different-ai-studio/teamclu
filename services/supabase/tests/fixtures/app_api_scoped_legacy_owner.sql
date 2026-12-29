-- Synthetic non-superuser for the three new cross-owner calls and nested
-- finish. Existing B1, source hashing and unrelated DEFINERs stay unchanged.
create role scoped_legacy_owner nologin noinherit nobypassrls;
grant usage on schema amux to scoped_legacy_owner;
alter function amux.runtime_app(uuid,uuid) owner to scoped_legacy_owner;
alter function amux.app_api_stage_one_publisher_is_current(uuid,uuid,bigint,uuid) owner to scoped_legacy_owner;
alter function amux.app_api_stage_one_publisher_direct_finish(uuid,uuid,bigint,uuid,boolean,text,text,jsonb)
  owner to scoped_legacy_owner;
alter function amux.app_api_stage_one_publisher_finish(uuid,uuid,bigint,uuid,boolean,text,text)
  owner to scoped_legacy_owner;
grant execute on function amux.app_api_stage_one_publisher_source_matches(uuid,bigint,bytea) to scoped_legacy_owner;
grant select on amux.apps,amux.app_environment_migrations,amux.app_environments,
  amux.app_environment_runtime to scoped_legacy_owner;
grant select,update on amux.app_api_environments,amux.app_api_jobs to scoped_legacy_owner;
grant insert on amux.app_api_audit_events to scoped_legacy_owner;
grant select,insert,update on amux.app_api_gateway_releases to scoped_legacy_owner;
grant select,insert,delete on amux.app_api_direct_routes to scoped_legacy_owner;
-- Isolated synthetic rows only. Table ACLs above constrain operations.
select format('create policy legacy_fixture on amux.%I to scoped_legacy_owner using (true) with check (true)',t)
from unnest(array['apps','app_environment_migrations','app_environments','app_environment_runtime',
  'app_api_environments','app_api_jobs','app_api_audit_events','app_api_gateway_releases','app_api_direct_routes']) t \gexec
