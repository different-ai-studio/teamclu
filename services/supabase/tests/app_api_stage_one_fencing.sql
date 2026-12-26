-- Full migrated schema privileges and publisher protocol surface.
-- PGlite and native PG17 fixtures exercise the jobs and concurrent snapshots.
begin;
select plan(10);

select is((
  select count(*)::int from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='amux' and p.proname like 'app_api_stage_one_publisher_%'
    and (has_function_privilege('anon',p.oid,'execute') or has_function_privilege('authenticated',p.oid,'execute'))
),0,'no client can call publisher RPCs');
select is((
  select array_agg(replace(p.proname::text,'app_api_stage_one_publisher_','') order by p.proname collate "C")
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='amux' and p.proname like 'app_api_stage_one_publisher_%'
    and has_function_privilege('service_role',p.oid,'execute')
),array['begin','can_refresh','claim','direct_claim','direct_finish','end','finish','prepare','renew','snapshot'],
 'only the documented lease and direct management RPCs are callable as service role');
select is((
  select count(*)::int from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='amux' and p.proname like 'app_api_stage_one_publisher_%'
    and not (p.prosecdef and coalesce(p.proconfig @> array['search_path=pg_catalog, amux'],false))
),0,'all publisher functions use security definer and a fixed search path');
select ok(not has_column_privilege('service_role','amux.app_api_jobs','publisher_snapshot_hash','UPDATE'),'hash pin can only be written by RPC');
select ok(not has_column_privilege('service_role','amux.app_api_environments','stage_one_publisher_managed','UPDATE'),'publisher mode can only be written by RPC');
select is(amux.app_api_stage_one_publisher_snapshot(gen_random_uuid(),gen_random_uuid(),1,gen_random_uuid()),null::jsonb,'unknown lease cannot read a snapshot');
select is(amux.app_api_stage_one_publisher_prepare(gen_random_uuid(),gen_random_uuid(),1,gen_random_uuid(),repeat('a',64)),false,'unknown lease cannot pin');
select is(amux.app_api_stage_one_publisher_finish(gen_random_uuid(),gen_random_uuid(),1,gen_random_uuid(),true,repeat('a',64),null),false,'unknown lease cannot acknowledge');

select ok(not has_table_privilege('authenticated','amux.app_api_direct_routes','SELECT')
 and not has_table_privilege('anon','amux.app_api_direct_routes','SELECT'),'client roles cannot read evidence');
select ok(not has_table_privilege('service_role','amux.app_api_direct_routes','INSERT,UPDATE,DELETE')
 and not has_column_privilege('service_role','amux.app_api_gateway_releases','direct_routes_hash','UPDATE'),
 'service cannot write evidence outside fenced RPC');
select * from finish();
rollback;
