-- Read-only before first apply. Bind the independently reviewed predecessor
-- via psql -v predecessor_count=... -v predecessor_md5=... . Never derive
-- these inputs from the database under test. No partial-batch retries here.
with roles as (
 select 'teamclu_platform_admin'::regrole::oid old_owner,
        'teamclu_migration_owner'::regrole::oid ddl
), ledger as (
 select count(*) n,md5(string_agg(filename,chr(10) order by filename collate "C")) digest,
   count(*) filter(where filename like '20261231060%') present
 from _selfhost.schema_migrations
), entries(sig,expected) as (values
 ('amux.environment_operation(uuid,uuid,uuid,text,jsonb)','e88ed524b7bf721ea459e4f45e333985'),
 ('amux.assert_environment_fence(uuid,uuid,uuid,bigint)','9ff80fe3ef3b218ad37970f03cd8aeab')
), dependencies(sig) as (
 select unnest(array[
  'amux.environment_operation(uuid,uuid,uuid,text,jsonb)',
  'amux.lock_environment_snapshots(uuid[],uuid[])','amux.read_environment_snapshot(uuid,uuid,uuid)',
  'amux.app_api_resolve_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text)',
  'amux.app_api_scoped_binding(uuid,uuid,uuid,text)','amux.assert_environment_fence(uuid,uuid,uuid,bigint)',
  'amux.operation_fence(amux.app_environment_operations)','amux.app_api_lock_environment_edge(uuid)',
  'amux.app_api_environment_admin(uuid,jsonb)','amux.app_api_actor(uuid,uuid,text)',
  'amux.app_api_environment_edge_ready(uuid)','amux.app_api_scoped_origin(uuid,uuid,uuid)',
  'amux.app_api_scoped_public_key(uuid,uuid,uuid)','amux.runtime_app(uuid,uuid)'])
), checks(item,ok) as (
 select 'ledger '||n||'/'||digest, n=:'predecessor_count'::integer and digest=:'predecessor_md5' and present=0 from ledger
 union all
 select 'PG17 and closed DDL window',current_setting('server_version_num')::int/10000=17
  and not has_schema_privilege(old_owner,'amux','create') and has_schema_privilege(old_owner,'amux','usage')
  and has_schema_privilege(ddl,'amux','create') and has_schema_privilege(ddl,'amux','usage')
  -- Permit only the existing direct SET-only runner path, or no membership.
    and not (pg_has_role(ddl,old_owner,'member') or pg_has_role(old_owner,ddl,'usage')
    or exists(select from pg_auth_members m where m.member=old_owner
      and ((m.roleid=ddl and (m.inherit_option or m.admin_option or not m.set_option))
        or (m.roleid<>ddl and pg_has_role(m.roleid,ddl,'member')))))
  and not exists(select from pg_roles where oid in (ddl,old_owner) and (rolsuper or rolbypassrls))
 from roles
 union all
 select 'entry '||sig,p.proowner=old_owner and p.prosecdef and md5(pg_get_functiondef(p.oid))=expected
   and has_function_privilege('service_role',p.oid,'execute')
   and not has_function_privilege('anon',p.oid,'execute')
   and not has_function_privilege('authenticated',p.oid,'execute')
 from roles cross join entries left join pg_proc p on p.oid=to_regprocedure(sig)
 union all
 select 'execute '||sig,has_function_privilege(ddl,p.oid,'execute') and
   (p.proowner=ddl or not has_function_privilege(ddl,p.oid,'execute with grant option'))
 from roles cross join dependencies left join pg_proc p on p.oid=to_regprocedure(sig)
 union all
 select 'select '||t,has_table_privilege(ddl,to_regclass('amux.'||t),'select')
 from roles cross join unnest(array['apps','actors','members','app_environments','app_environment_operations',
   'app_environment_deployments','app_environment_gateways','app_api_scoped_placements','app_api_environment_identities',
   'app_api_environment_edges','app_api_scoped_withdrawals','app_api_identity_retirements','app_api_scoped_key_jobs',
   'app_secrets','app_releases','app_release_archive_recoveries','app_environment_bindings','app_environment_migrations',
   'app_api_scoped_origins','app_api_environments','app_api_gateway_releases','app_api_jobs','app_api_scoped_observations',
   'app_api_environment_edge_attempts','environment_gateway_dependencies']) t
 union all
 select 'legacy execute '||sig,has_function_privilege(old_owner,to_regprocedure(sig),'execute')
 from roles cross join unnest(array['amux.read_environment_snapshot(uuid,uuid,uuid)',
   'amux.assert_initial_environment_fence(uuid,uuid,uuid,bigint)',
   'amux.operation_fence(amux.app_environment_operations)',
   'amux.bind_environment_result(uuid,bigint,amux.apps,jsonb)']) sig
 union all
 select 'legacy gateway view',has_table_privilege(old_owner,'amux.environment_gateway_dependencies','select')
 from roles
 union all
 select 'scoped RLS '||t,c.relowner=ddl and c.relrowsecurity and not c.relforcerowsecurity
 from roles cross join unnest(array['app_api_scoped_withdrawals','app_api_identity_retirements',
   'app_api_scoped_key_jobs','app_api_scoped_placements','app_api_environment_identities','app_api_environment_edges']) t
 left join pg_class c on c.oid=to_regclass('amux.'||t)
 union all
 select 'legacy RLS '||t,has_table_privilege(old_owner,c.oid,'select')
  and has_table_privilege(old_owner,c.oid,'update') and c.relrowsecurity and not c.relforcerowsecurity
  and (c.relowner=old_owner or exists(select from pg_policy pol where pol.polrelid=c.oid
   and pol.polpermissive and pol.polcmd='*' and (old_owner=any(pol.polroles) or 0=any(pol.polroles))))
 from roles cross join unnest(array['apps','app_environments','app_environment_operations',
    'app_environment_deployments','app_environment_runtime','app_environment_variables']) t
 left join pg_class c on c.oid=to_regclass('amux.'||t)
 union all
 -- Mirror the row_security_active preconditions of 060000 and 060100 for
 -- the DDL identity, even when this report is run by another login.
 select 'DDL visibility '||t,not c.relrowsecurity or (not c.relforcerowsecurity and c.relowner=ddl)
 from roles cross join unnest(array['apps','app_environments','app_environment_operations',
    'app_environment_deployments','app_environment_gateways','app_api_scoped_placements',
    'app_api_environment_identities','app_api_environment_edges','app_api_scoped_withdrawals',
    'app_api_identity_retirements','app_api_scoped_key_jobs']) t
 left join pg_class c on c.oid=to_regclass('amux.'||t)
 union all
 select 'lock '||t,has_any_column_privilege(ddl,to_regclass('amux.'||t),'update')
 from roles cross join unnest(array['apps','app_environment_operations','app_environment_deployments',
  'app_api_environment_edges','actors','members','app_api_environments']) t
 union all
 select perm||' '||t,has_table_privilege(ddl,to_regclass('amux.'||t),perm)
 from roles cross join (values ('app_environment_operations','references'),('app_environment_deployments','references'),
  ('app_api_environment_edges','references'),('app_environment_registrations','trigger'),
  ('app_environment_operations','trigger'),('app_api_scoped_origins','insert'),('app_api_scoped_origins','update')) v(t,perm)
)
-- Any row blocks. ACLs alone cannot prove RLS visibility or actor-specific access.
select item from checks where ok is not true order by item;
