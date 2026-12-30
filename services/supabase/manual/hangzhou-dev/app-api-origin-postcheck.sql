-- Read-only. Check the effective grants after the complete origin batch.
do $check$
declare
  obj text; who text; f record;
  rpc text[] := array[
    'app_api_resolve_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text)',
    'app_api_scoped_placement(uuid,uuid,uuid,uuid,uuid,uuid,text,text)',
    'app_api_b1_deployment(uuid,jsonb,text,uuid,jsonb)','app_api_b1_serving(uuid,uuid,uuid)',
    'app_api_apig_verified(uuid,uuid,uuid,text,bigint,bigint)',
    'app_api_apig_claim(uuid,text,integer)','app_api_apig_next(uuid,text,integer)',
    'app_api_origin_secret(uuid,uuid,uuid,text,jsonb,bigint)',
    'app_api_origin_catalog(uuid,text,uuid,uuid,jsonb,uuid,jsonb)',
    'app_api_origin_namespace_reserved(uuid,uuid)',
    'app_api_origin_next(uuid,integer)','app_api_origin_current(uuid,uuid)',
    'app_api_origin_finish(uuid,uuid,text,text)','app_api_origin_acceptance(uuid,uuid,uuid,text)',
    'app_api_origin_writing(uuid,uuid)','app_api_origin_written(uuid,uuid)',
    'app_api_origin_status(uuid,uuid,uuid,text)','app_api_apig_origin_next(uuid,text,integer)',
    'app_api_apig_material(uuid,bigint,uuid)'];
begin
  foreach obj in array array['app_api_origin_checks','app_api_origin_documents','app_api_origin_deployments'] loop
    if not exists(select from pg_class where oid=to_regclass('amux.'||obj)
      and relowner='teamclu_migration_owner'::regrole and relrowsecurity) then
      raise exception 'missing table, owner mismatch or RLS disabled: %',obj;
    end if;
    foreach who in array array['anon','authenticated','service_role'] loop
      if has_table_privilege(who,'amux.'||obj,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        or has_any_column_privilege(who,'amux.'||obj,'SELECT,INSERT,UPDATE,REFERENCES') then
        raise exception 'unexpected direct table access: % %',who,obj;
      end if;
    end loop;
  end loop;
  if not has_schema_privilege('service_role','amux','USAGE') then raise exception 'missing schema usage'; end if;
  foreach obj in array rpc loop
    if has_function_privilege('service_role',to_regprocedure('amux.'||obj),'EXECUTE') is not true then
      raise exception 'missing RPC or EXECUTE: %',obj;
    end if;
  end loop;
  for f in select p.oid,p.proowner,p.oid::regprocedure as signature from pg_proc p
    where p.pronamespace='amux'::regnamespace and
      (p.proname like 'app\_api\_origin\_%' or p.proname in (
       'app_api_b1_lock','app_api_b1_check','app_api_b1_serving','app_api_b1_deployment',
       'app_api_scoped_placement','app_api_resolve_environment_edge','app_api_apig_verified',
       'app_api_apig_claim','app_api_apig_next','app_api_after_origin_cutover','app_api_install_origin_scope','app_api_pin_caller_origin',
       'app_api_pin_origin_mode','app_api_require_origin_rule','app_api_apig_origin_next','app_api_claim_executor','app_api_next_executor',
       'app_api_reject_legacy_probe','app_api_fc3_material','app_api_b1_base_material','app_api_b1_material',
       'app_api_apig_material','app_api_fc3_delivery','app_api_apig_delivery'))
  loop
    if f.proowner <> 'teamclu_migration_owner'::regrole
      or has_function_privilege('anon',f.oid,'EXECUTE')
      or has_function_privilege('authenticated',f.oid,'EXECUTE')
      or has_function_privilege('service_role',f.oid,'EXECUTE') <>
        exists(select from unnest(rpc) r where to_regprocedure('amux.'||r)=f.oid) then
      raise exception 'unexpected owner or execution rights: %',f.signature;
    end if;
  end loop;
end
$check$;
