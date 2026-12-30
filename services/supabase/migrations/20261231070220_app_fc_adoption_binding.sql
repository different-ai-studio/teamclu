-- Keep B1 lock ordering. begin_fc_operation locks the environment and checks
-- the fence on both new operations and replay. Throwing here rolls back the
-- reservation, including generation and sticky mode, before any cloud write.
do $preflight$
begin
  if not has_function_privilege(current_user,'amux.begin_fc_operation(uuid,uuid,uuid,jsonb,text,text,text)','execute')
    or not has_table_privilege(current_user,'amux.app_environments','select')
    or row_security_active('amux.app_environments'::regclass)
  then raise exception 'fc_adoption_precheck' using errcode='42501'; end if;
end $preflight$;

create function amux.begin_fc_adoption(p_user uuid,p_app uuid,p_environment uuid,p_target jsonb,
  p_key text,p_generation text,p_binding_revision text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare fence jsonb;
begin
  fence:=amux.begin_fc_operation(p_user,p_app,p_environment,p_target,'adopt',p_key,p_generation);
  if not exists(select from amux.app_environments where app_id=p_app and id=p_environment
    and binding_revision::text=p_binding_revision)
  then raise exception 'snapshot_stale' using errcode='PT409'; end if;
  return fence;
end $$;

revoke all on function amux.begin_fc_adoption(uuid,uuid,uuid,jsonb,text,text,text) from public,anon,authenticated;
grant execute on function amux.begin_fc_adoption(uuid,uuid,uuid,jsonb,text,text,text) to service_role;
