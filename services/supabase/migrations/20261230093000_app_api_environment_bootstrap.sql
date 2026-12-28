-- Service-only preparation. Both complete eligibility sets come from trusted
-- platform placement, never HTTP parameters, a ready-state lookup or a user.
-- This initializes absent policy only. Changes require separate reconciliation.
create function amux.app_api_bootstrap_environment_edge(
  p_actor uuid,p_caller uuid,p_ce uuid,p_target uuid,p_te uuid,p_op uuid,p_method text,p_path text,
  p_caller_gateways uuid[],p_target_gateways uuid[]
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  shared uuid[]; current_ids uuid[]; placement record; t jsonb; c jsonb;
begin
  perform amux.lock_environment_snapshots(array[p_caller,p_target],array[p_ce,p_te]);
  c:=amux.read_environment_snapshot(p_actor,p_caller,p_ce);
  t:=amux.read_environment_snapshot(p_actor,p_target,p_te);
  if c->>'teamId' is distinct from t->>'teamId' then
    raise exception 'invalid_environment_pair' using errcode='PT404';
  end if;
  if t->>'effectiveRole' is distinct from 'admin' or not exists(
    select from amux.members where id=p_actor and status='active'
  ) then raise exception 'app_api_forbidden' using errcode='PT403'; end if;
  if (c @> '{"lifecycle":"active","frozen":false}' and
      t @> '{"lifecycle":"active","frozen":false,"protected":false}') is not true then
    raise exception 'app_api_context_conflict' using errcode='PT409';
  end if;
  shared:=array(select unnest(p_caller_gateways) intersect select unnest(p_target_gateways));
  if cardinality(shared)<>1 then
    raise exception 'app_api_ambiguous_environment' using errcode='PT409';
  end if;
  for placement in select * from (values
    (p_caller,p_ce,p_caller_gateways),(p_target,p_te,p_target_gateways)
  ) as placements(aid,eid,ids) loop
    if (select count(*) from amux.app_api_environments where id=any(placement.ids))
        is distinct from cardinality(placement.ids) then
      raise exception 'app_api_invalid_placement' using errcode='PT409';
    end if;
    current_ids:=array(select gateway_environment_id from amux.app_api_gateway_candidates
      where app_id=placement.aid and app_environment_id=placement.eid order by gateway_environment_id);
    if cardinality(current_ids)=0 then
      insert into amux.app_api_gateway_candidates
        select placement.aid,placement.eid,unnest(placement.ids);
    elsif current_ids is distinct from array(select unnest(placement.ids) order by 1) then
      raise exception 'app_api_placement_changed' using errcode='PT409';
    end if;
  end loop;
  insert into amux.app_api_environment_operations(app_id,app_environment_id,gateway_environment_id,operation_id)
    select p_target,p_te,shared[1],id from amux.app_api_operations
    where app_id=p_target and id=p_op and method=p_method and path=p_path
    on conflict do nothing;
  return amux.app_api_resolve_environment_edge(p_actor,p_caller,p_ce,p_target,p_te,p_op,p_method,p_path);
end $$;
revoke all on function amux.app_api_bootstrap_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid[],uuid[])
  from public,anon,authenticated,service_role;
grant execute on function amux.app_api_bootstrap_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid[],uuid[])
  to service_role;
