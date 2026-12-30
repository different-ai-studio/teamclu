-- Run before the first APIG migration, after C1. Read-only, as the actual
-- migration role. The release job separately validates the predecessor ledger.
-- Check row visibility against the independent DBA inventory, not just ACLs.
do $check$
declare obj text;
begin
  if current_user <> 'teamclu_migration_owner' or not has_schema_privilege('amux','usage')
     or not has_schema_privilege('amux','create') or exists(
       select from pg_roles where rolname=current_user and (rolsuper or rolbypassrls))
     or to_regclass('amux.app_api_apig_gateways') is not null
  then raise exception 'unexpected APIG predecessor or role'; end if;
  foreach obj in array array[
    'amux.api_retirement_guard()','amux.app_api_b1_check(uuid,uuid,text,uuid,text,boolean)',
    'amux.app_api_b1_material(uuid)','amux.app_api_b1_serving(uuid,uuid,uuid)'
  ] loop
    if not exists(select from pg_proc where oid=to_regprocedure(obj) and proowner=current_user::regrole)
    then raise exception 'owner mismatch %',obj; end if;
  end loop;
  foreach obj in array array[
    'amux.lock_environment_snapshots(uuid[],uuid[])','amux.read_environment_snapshot(uuid,uuid,uuid)',
    'amux.app_api_scoped_placement(uuid,uuid,uuid,uuid,uuid,uuid,text,text)',
    'amux.app_api_bootstrap_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid[],uuid[])',
    'amux.app_api_issue_environment_caller(uuid,uuid,uuid,bigint,uuid,uuid,text)',
    'amux.app_api_revoke_environment_edge(uuid,uuid)','amux.app_api_lock_environment_edge(uuid)',
    'amux.app_api_prepare_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text,jsonb,uuid)',
    'amux.app_api_resolve_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text)',
    'amux.app_api_environment_admin(uuid,jsonb)','amux.app_api_b1_grant_status(uuid,uuid,uuid,uuid)',
    'amux.app_api_b1_denial_challenges(uuid,uuid)','amux.app_api_scoped_binding(uuid,uuid,uuid,text)',
    'amux.app_api_scoped_public_key(uuid,uuid,uuid)','amux.runtime_app(uuid,uuid)'
  ] loop
    if has_function_privilege(to_regprocedure(obj),'execute') is not true
    then raise exception 'missing EXECUTE %',obj; end if;
  end loop;
  foreach obj in array array['amux.app_api_withdrawal_queue','amux.app_environment_operations',
    'amux.app_api_environment_edges','amux.app_api_b1_receipts'] loop
    if not has_table_privilege(obj,'trigger') then raise exception 'missing TRIGGER %',obj; end if;
  end loop;
  foreach obj in array array['amux.app_environment_fc_state','amux.app_api_b1_denials',
    'amux.app_api_environment_edge_attempts','amux.app_api_stage_one_routes','amux.app_api_callers','amux.app_api_environment_edges'] loop
    if not has_table_privilege(obj,'select') or row_security_active(obj::regclass)
    then raise exception 'cannot verify full inventory %',obj; end if;
  end loop;
  if (select relowner from pg_class where oid='amux.app_api_b1_receipts'::regclass) <> current_user::regrole
     or not has_column_privilege('amux.app_api_b1_receipts','attempt_id','references')
     or not has_column_privilege('amux.app_api_environment_edges','id','references')
     or not has_column_privilege('amux.app_api_environments','id','references')
  then raise exception 'missing APIG table ownership or references'; end if;
  if not has_table_privilege('amux.environment_gateway_dependencies','select')
     or not has_column_privilege('amux.app_api_operations','id','select')
     or not has_column_privilege('amux.app_api_operations','app_id','select')
  then raise exception 'missing dependency or diagnostics access'; end if;
end $check$;

select count(id) visible_operations, count(distinct app_id) visible_apps,
  row_security_active('amux.app_api_operations'::regclass) operations_rls
from amux.app_api_operations;
