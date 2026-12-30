-- Discover one grant without exposing caller lists, credentials or deployment internals.
-- Keep the same lock order and human admin fence as app_api_apig_manage.
create function amux.app_api_apig_diagnose(p_user uuid,p_target uuid,p_te uuid,p_caller uuid,p_ce uuid,p_op uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid; t jsonb; c jsonb; edge uuid; receipt jsonb;
begin
  select x.id into actor from amux.apps a join amux.actors x on x.team_id=a.team_id
    -- Reject foreign callers before checking whether their environment exists.
    join amux.apps caller on caller.id=p_caller and caller.team_id=a.team_id
    where a.id=p_target and x.user_id=p_user and x.actor_type='member';
  if actor is null then raise exception 'app_api_forbidden' using errcode='PT403'; end if;
  perform amux.lock_environment_snapshots(array[p_caller,p_target],array[p_ce,p_te]);
  t:=amux.read_environment_snapshot(actor,p_target,p_te);
  if not amux.app_api_environment_admin(actor,t) then raise exception 'app_api_forbidden' using errcode='PT403'; end if;
  c:=amux.read_environment_snapshot(actor,p_caller,p_ce);
  if c->>'teamId' is distinct from t->>'teamId'
    then raise exception 'invalid_environment_pair' using errcode='PT404'; end if;
  -- The active index allows only one live edge. A revoked edge remains
  -- queryable for withdrawal tracking even after its gateway is detached.
  select e.id into edge from amux.app_api_environment_edges e
    where (e.caller_app_id,e.caller_app_environment_id,e.target_app_id,e.target_app_environment_id,e.operation_id)
       =(p_caller,p_ce,p_target,p_te,p_op) and e.team_id=(t->>'teamId')::uuid
      and (e.scoped_projection or exists(select from amux.app_api_apig_rules r where r.edge_id=e.id))
    order by e.revoked_at desc nulls first,e.id limit 1;
  if found then
    receipt:=amux.app_api_apig_manage('get',p_user,p_target,p_te,edge,null,null,null,null);
  end if;
  return jsonb_build_object('grant',receipt);
end $$;

-- The discovery catalog hides retiring operations before their withdrawal
-- finishes. Use the same operation identity as the original diagnostic RPC.
-- Require existing read access. Do not grant table privileges in a migration.
do $precheck$
begin
  if not has_column_privilege(current_user,'amux.app_api_operations','id','select')
    or not has_column_privilege(current_user,'amux.app_api_operations','app_id','select')
  then raise exception 'app_api_diagnostic_owner_precheck' using errcode='42501'; end if;
end $precheck$;

create function amux.app_api_require_single_pair(p_app uuid,p_op uuid)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare multi boolean;
begin
  select caller.multi_environment_enabled_at is not null or target.multi_environment_enabled_at is not null
    into multi from amux.app_api_operations op
    join amux.apps target on target.id=op.app_id
    join amux.apps caller on caller.id=p_app and caller.team_id=target.team_id
    where op.id=p_op;
  -- Fail closed if RLS hides either app or the trusted operation binding.
  if not found then raise exception 'app_api_not_found' using errcode='PT404'; end if;
  if multi then raise exception 'explicit_environments_required' using errcode='PT409'; end if;
end $$;

create function amux.app_api_diagnose_single(p_caller_user_id uuid,p_app_id uuid,p_operation_id uuid,p_environment_id uuid)
returns jsonb language plpgsql security invoker set search_path=pg_catalog as $$
declare receipt jsonb;
begin
  -- The original RPC locks both apps. Check the irreversible markers
  -- before returning its result, while both locks are still held.
  receipt:=amux.app_api_diagnose(p_caller_user_id,p_app_id,p_operation_id,p_environment_id);
  perform amux.app_api_require_single_pair(p_app_id,p_operation_id);
  return receipt;
end $$;
revoke all on function amux.app_api_apig_diagnose(uuid,uuid,uuid,uuid,uuid,uuid),
 amux.app_api_require_single_pair(uuid,uuid),amux.app_api_diagnose_single(uuid,uuid,uuid,uuid)
 from public,anon,authenticated;
grant execute on function amux.app_api_apig_diagnose(uuid,uuid,uuid,uuid,uuid,uuid),
 amux.app_api_require_single_pair(uuid,uuid),amux.app_api_diagnose_single(uuid,uuid,uuid,uuid)
 to service_role;
