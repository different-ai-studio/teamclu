-- Read-only. Check database and owners against the release target before use.
-- CREATE is needed only during DDL. Keep USAGE for nested writer calls.
-- ACLs cannot prove RLS visibility. Rehearse the service path separately.
with roles as (
  select to_regrole('teamclu_migration_owner') as ddl,
    (select proowner from pg_proc where oid=to_regprocedure('amux.runtime_app(uuid,uuid)')) as legacy,
    (select relowner from pg_class where oid=to_regclass('amux.environment_gateway_dependencies')) as b1
), functions(signature) as (values
  ('amux.lock_environment_snapshots(uuid[],uuid[])'),
  ('amux.read_environment_snapshot(uuid,uuid,uuid)'),
  ('amux.runtime_app(uuid,uuid)'),
  ('amux.app_api_stage_one_publisher_is_current(uuid,uuid,bigint,uuid)'),
  ('amux.app_api_stage_one_publisher_direct_finish(uuid,uuid,bigint,uuid,boolean,text,text,jsonb)')
), checks(phase,principal,object_name,requirement,ok) as (
  select 'runtime',ddl,signature,'EXECUTE on legacy DEFINER',
    p.prosecdef and p.proowner<>ddl and p.proowner=case
      when signature like '%environment_snapshot%' then b1 else legacy end
      and has_function_privilege(ddl,p.oid,'EXECUTE')
      and not has_function_privilege(ddl,p.oid,'EXECUTE WITH GRANT OPTION')
  from roles cross join functions left join pg_proc p on p.oid=to_regprocedure(signature)
  union all
  select 'runtime',ddl,'amux.environment_gateway_dependencies','SELECT on legacy view',
    c.relkind='v' and c.relowner<>ddl and has_table_privilege(ddl,c.oid,'SELECT')
      and not has_table_privilege(ddl,c.oid,'SELECT WITH GRANT OPTION')
  from roles left join pg_class c on c.oid=to_regclass('amux.environment_gateway_dependencies')
  union all
  select 'runtime',ddl,'teamclu_migration_owner','NOLOGIN NOSUPERUSER NOBYPASSRLS',
    not (rolcanlogin or rolsuper or rolbypassrls)
  from roles left join pg_roles on oid=ddl
  union all
  select case when priv='CREATE' then 'ddl' else 'runtime' end,ddl,s,priv,
    has_schema_privilege(ddl,to_regnamespace(s),priv)
  from roles cross join unnest(array['amux','app_api_writer']) s
    cross join unnest(array['CREATE','USAGE']) priv
  union all
  select 'ddl',ddl,signature,'OWNER for replacement or rename',p.proowner=ddl and p.prosecdef
  from roles cross join unnest(array['amux.guard_api_retained_references()',
    'amux.app_api_confirm_withdrawal(jsonb)']) signature
  left join pg_proc p on p.oid=to_regprocedure(signature)
  union all
  select 'ddl',ddl,'amux.'||t,'OWNER for ALTER, trigger or FK',c.relowner=ddl
  from roles cross join unnest(array[
    'app_api_environments','app_environments','app_environment_deployments','app_api_environment_identities',
    'app_api_environment_edges','app_api_environment_edge_attempts','app_api_jobs','app_secrets',
    'app_api_identity_retirements','app_api_environment_edge_audit','app_environment_operations']) t
  left join pg_class c on c.oid=to_regclass('amux.'||t)
  union all
  select 'reverse',legacy,'amux.'||t,priv,has_table_privilege(legacy,to_regclass('amux.'||t),priv)
  from roles cross join (values
    ('apps','SELECT'),('app_environment_migrations','SELECT'),('app_environments','SELECT'),
    ('app_environment_runtime','SELECT'),('app_api_environments','SELECT'),('app_api_environments','UPDATE'),
    ('app_api_jobs','SELECT'),('app_api_jobs','UPDATE'),('app_api_audit_events','INSERT'),
    ('app_api_gateway_releases','SELECT'),('app_api_gateway_releases','INSERT'),
    ('app_api_gateway_releases','UPDATE'),('app_api_direct_routes','DELETE'),
    ('app_api_direct_routes','SELECT'),('app_api_direct_routes','INSERT')
  ) as reverse_acl(t,priv)
  union all
  select 'reverse',legacy,signature,'EXECUTE',has_function_privilege(legacy,to_regprocedure(signature),'EXECUTE')
  from roles cross join unnest(array[
    'amux.app_api_stage_one_publisher_finish(uuid,uuid,bigint,uuid,boolean,text,text)',
    'amux.app_api_stage_one_publisher_source_matches(uuid,bigint,bytea)']) signature
)
select current_database(),session_user,current_user,b1::regrole as snapshot_owner,
  legacy::regrole as publisher_owner,phase,principal::regrole,object_name,requirement,
  case when ok then 'ok' else 'MISSING_OR_UNEXPECTED' end as status
from checks cross join roles order by phase,object_name,requirement;
