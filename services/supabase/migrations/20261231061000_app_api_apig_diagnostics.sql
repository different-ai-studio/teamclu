-- Discover one grant without exposing caller lists, credentials or deployment internals.
-- Keep the same lock order and human admin fence as app_api_apig_manage.
create function amux.app_api_apig_diagnose(p_user uuid,p_target uuid,p_te uuid,p_caller uuid,p_ce uuid,p_op uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid; t jsonb; c jsonb; edge uuid; receipt jsonb;
begin
  select x.id into actor from amux.apps a join amux.actors x on x.team_id=a.team_id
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

-- Resolve the target through the authenticated catalog. Neither table
-- privileges on legacy operations nor a new owner of the old RPC are needed.
create function amux.app_api_single_team(p_app uuid)
returns uuid language plpgsql security definer set search_path=pg_catalog as $$
declare tid uuid; multi boolean;
begin
  select team_id,multi_environment_enabled_at is not null into tid,multi from amux.apps where id=p_app;
  if not found then raise exception 'app_api_not_found' using errcode='PT404'; end if;
  if multi then raise exception 'explicit_environments_required' using errcode='PT409'; end if;
  return tid;
end $$;

create function amux.app_api_diagnose_single(p_caller_user_id uuid,p_app_id uuid,p_operation_id uuid,p_environment_id uuid)
returns jsonb language plpgsql security invoker set search_path=pg_catalog as $$
declare receipt jsonb; tid uuid; target uuid;
begin
  -- The original RPC locks both apps. Check the irreversible markers
  -- before returning its result, while both locks are still held.
  receipt:=amux.app_api_diagnose(p_caller_user_id,p_app_id,p_operation_id,p_environment_id);
  tid:=amux.app_api_single_team(p_app_id);
  target:=(amux.app_api_catalog(p_caller_user_id,'detail',tid,null,
    jsonb_build_object('operationId',p_operation_id,'gatewayEnvironmentId',p_environment_id))->>'appId')::uuid;
  if amux.app_api_single_team(target) is distinct from tid then
    raise exception 'app_api_not_found' using errcode='PT404';
  end if;
  return receipt;
end $$;
revoke all on function amux.app_api_apig_diagnose(uuid,uuid,uuid,uuid,uuid,uuid),
 amux.app_api_single_team(uuid),amux.app_api_diagnose_single(uuid,uuid,uuid,uuid)
 from public,anon,authenticated;
grant execute on function amux.app_api_apig_diagnose(uuid,uuid,uuid,uuid,uuid,uuid),
 amux.app_api_single_team(uuid),amux.app_api_diagnose_single(uuid,uuid,uuid,uuid)
 to service_role;
