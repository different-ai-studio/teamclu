-- Run against the migrated full current schema with pgTAP installed.
-- PGlite's isolated fixture exercises mutations separately; this is final-schema coverage.
begin;
select plan(18);
select is((select count(*)::integer from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='amux' and relname in ('app_api_environments','app_api_callers','app_api_signing_keys','app_api_jobs','app_api_gateway_releases','app_api_audit_events','app_api_idempotency') and relrowsecurity),7,'all foundation tables have RLS');
select ok(not has_table_privilege('authenticated','amux.app_api_callers','SELECT'),'clients cannot read callers');
select ok(not has_table_privilege('anon','amux.app_api_jobs','SELECT'),'anonymous cannot read jobs');
select ok(not has_table_privilege('authenticated','amux.app_secrets','SELECT'),'clients cannot read ciphertext');
select ok(not has_table_privilege('service_role','amux.app_api_jobs','UPDATE'),'service cannot bypass fence with raw job updates');
select ok(has_function_privilege('service_role','amux.app_api_ensure_caller(uuid,uuid,text,text)','EXECUTE'),'service can mint caller');
select is((select count(*)::integer from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='amux' and proname in ('app_api_ensure_caller','app_api_ack_caller_deploy','app_api_enqueue','app_api_claim','app_api_lease_valid','app_api_renew','app_api_finish','app_api_invalidate_app') and (has_function_privilege('anon',p.oid,'EXECUTE') or has_function_privilege('authenticated',p.oid,'EXECUTE'))),0,'no client foundation RPC execution');
select is((select count(*)::integer from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='amux' and proname in ('app_api_ensure_caller','app_api_ack_caller_deploy','app_api_enqueue','app_api_claim','app_api_lease_valid','app_api_renew','app_api_finish','app_api_invalidate_app') and prosecdef and proconfig @> array['search_path=pg_catalog, amux']),8,'all routines fix their search_path');
select ok(not has_function_privilege('service_role','amux.app_api_invalidate_app()','EXECUTE'),'trigger is not a service RPC');
select ok(not amux.app_api_lease_valid(gen_random_uuid(),gen_random_uuid(),1,gen_random_uuid()),'unknown lease is invalid');
select is((select count(*)::integer from information_schema.columns where table_schema='amux' and table_name like 'app_api_%' and column_name in ('ciphertext','password','private_key','private_key_pem')),0,'foundation relations contain no secret material');
select is(obj_description('amux.app_api_environments'::regclass),'ops-mcp-reader: business','environment metadata classified');
select is(obj_description('amux.app_api_audit_events'::regclass),'ops-mcp-reader: business','redacted audit classified');
select ok(coalesce(obj_description('amux.app_api_jobs'::regclass),'') !~ 'ops-mcp-reader: business','lease tokens excluded from business readers');
select ok(coalesce(obj_description('amux.app_api_idempotency'::regclass),'') !~ 'ops-mcp-reader: business','idempotency excluded from business readers');
select ok(coalesce(obj_description('amux.app_api_callers'::regclass),'') !~ 'ops-mcp-reader: business','caller credential metadata excluded from business readers');
select ok(exists(select 1 from pg_trigger where tgrelid='amux.apps'::regclass and tgname='app_api_app_lifecycle' and not tgisinternal),'current App update lifecycle hook installed');
select ok(exists(select 1 from pg_trigger where tgrelid='amux.apps'::regclass and tgname='app_api_app_delete' and not tgisinternal),'App deletion hook installed');
select * from finish();
rollback;
