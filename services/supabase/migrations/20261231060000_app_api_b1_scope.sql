do $preflight$
begin
 if exists(select from unnest(array[
    'amux.lock_environment_snapshots(uuid[],uuid[])','amux.read_environment_snapshot(uuid,uuid,uuid)',
    'amux.app_api_resolve_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text)',
    'amux.app_api_scoped_binding(uuid,uuid,uuid,text)']) sig
    where not has_function_privilege(current_user,sig,'execute'))
 or not has_table_privilege(current_user,'amux.environment_gateway_dependencies','select')
 or not has_table_privilege(current_user,'amux.app_environment_registrations','trigger')
 -- FOR SHARE and FOR UPDATE both require UPDATE on at least one column.
 or exists(select from unnest(array['amux.apps','amux.app_environment_operations',
    'amux.app_environment_deployments','amux.app_api_environment_edges']) t
    where not has_any_column_privilege(current_user,t,'update'))
 or exists(select from unnest(array['amux.app_environment_operations','amux.app_api_environment_edges']) t
    where not has_table_privilege(current_user,t,'references'))
 or exists(select from unnest(array['amux.apps','amux.app_environments','amux.app_environment_operations','amux.app_environment_deployments',
    'amux.app_environment_gateways','amux.app_api_scoped_placements','amux.app_api_environment_identities',
    'amux.app_api_environment_edges']) t where not has_table_privilege(current_user,t,'select')
    or row_security_active(t::regclass))
 then raise exception 'b1_scope_precheck' using errcode='42501'; end if;
end $preflight$;

-- Deployment confirmation and API grant are separate facts. The original
-- operation owns the immutable set. No API role may write it or read it.
create table amux.app_api_deploy_scopes (
  operation_id uuid not null references amux.app_environment_operations(id) on delete cascade,
  app_id uuid not null, environment_id uuid not null,
  edge_id uuid not null references amux.app_api_environment_edges(id),
  gateway_environment_id uuid not null,
  actor_id uuid not null, generation bigint not null, binding_revision bigint not null,
  attempt_id uuid not null, begin_hash text not null, approved_scope jsonb not null,
  primary key(operation_id,edge_id)
);
create index app_api_deploy_scope_attempt on amux.app_api_deploy_scopes(environment_id,attempt_id);
alter table amux.app_api_deploy_scopes enable row level security;
revoke all on amux.app_api_deploy_scopes from public,anon,authenticated,service_role;

-- B1 management already holds the app lock. Cover reservations made before
-- onboarding too. A rejected completion rolls back its environment insert.
-- Allow cancellation and expiry to release outstanding registrations.
create function amux.app_api_b1_guard_registration() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select from amux.app_api_scoped_placements where app_id=new.app_id)
   or exists(select from amux.app_api_environment_identities where app_id=new.app_id)
 then raise exception 'environment_conflict' using errcode='PT409'; end if;
 return new;
end $$;
create trigger b1_guard_registration before insert or update of state on amux.app_environment_registrations
 for each row when (new.state in ('pending','sending','complete'))
 execute function amux.app_api_b1_guard_registration();
revoke all on function amux.app_api_b1_guard_registration() from public,anon,authenticated,service_role;

-- Include revoked peers of the latest attempt: definitive failure can arrive
-- after revocation. The list is only for locking, never for authorization.
create function amux.app_api_b1_lock_edges(p_app uuid,p_environment uuid) returns uuid[]
language sql stable set search_path=pg_catalog as $$
  select array(
    select e.id from amux.app_api_environment_edges e where e.revoked_at is null
      and p_environment in (e.caller_app_environment_id,e.target_app_environment_id)
    union
    select s.edge_id from amux.app_api_deploy_scopes s
      join amux.app_environments a on a.id=s.environment_id and a.latest_attempt_id=s.attempt_id
      join amux.app_environment_operations o on o.id=s.operation_id
      join amux.app_api_environment_edges e on e.id=s.edge_id
      where a.app_id=p_app and a.id=p_environment and (o.finished_at is null
        -- A replay after purge cannot match the original facts. Historical
        -- IDs must not block reads or new deployments on the surviving end.
        or (o.state='failed' and o.generation=a.generation and o.binding_revision=a.binding_revision
          and exists(select from amux.app_environments where id=e.caller_app_environment_id and app_id=e.caller_app_id)
          and exists(select from amux.app_environments where id=e.target_app_environment_id and app_id=e.target_app_id)))
    order by 1)
$$;
revoke all on function amux.app_api_b1_lock_edges(uuid,uuid) from public,anon,authenticated,service_role;

create function amux.app_api_b1_lock(p_app uuid,p_environment uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare
  ids uuid[]:=amux.app_api_b1_lock_edges(p_app,p_environment);
  apps uuid[]; envs uuid[];
begin
  if cardinality(ids)>0 then
    select array_agg(a order by a,e),array_agg(e order by a,e) into apps,envs
      from amux.app_api_environment_edges x cross join lateral (values
        (x.caller_app_id,x.caller_app_environment_id),(x.target_app_id,x.target_app_environment_id)) p(a,e)
      where x.id=any(ids);
    perform amux.lock_environment_snapshots(apps,envs);
  else
    perform from amux.apps where id=p_app for no key update;
  end if;
  -- Never acquire a newly discovered peer lock out of order.
  if ids is distinct from amux.app_api_b1_lock_edges(p_app,p_environment) then
    raise exception 'deployment_peers_changed' using errcode='40001';
  end if;
  return cardinality(ids)>0
    or exists(select from amux.app_api_scoped_placements where app_id=p_app)
    or exists(select from amux.app_api_environment_identities where app_id=p_app)
    or exists(select from amux.app_environment_gateways where app_id=p_app);
end $$;

-- Only the four-argument admission entrypoint can bind a new reservation.
-- The fence and failed-finish paths can only compare existing snapshots.
create function amux.app_api_b1_check(p_app uuid,p_environment uuid,p_action text,p_operation uuid,
  p_failure_digest text,p_admit boolean)
returns boolean language plpgsql set search_path=pg_catalog as $$
declare
  o amux.app_environment_operations; edge amux.app_api_environment_edges;
  ids uuid[]; saved uuid[]; facts jsonb; batch jsonb:='{}'; s jsonb;
  c uuid; ce uuid; t uuid; te uuid; g uuid; caller jsonb; provider jsonb;
  revoked boolean:=false; bind_new boolean;
begin
  if p_action is distinct from 'deploy' or p_operation is null then return false; end if;
  select * into o from amux.app_environment_operations where id=p_operation and app_id=p_app
    and environment_id=p_environment and kind=p_action and (finished_at is null
      or (state='failed' and result_hash=p_failure_digest)) for update;
  if not found then return false; end if;
  saved:=array(select edge_id from amux.app_api_deploy_scopes where operation_id=o.id order by edge_id);
  bind_new:=cardinality(saved)=0;
  if bind_new and (not p_admit or o.state<>'reserved' or p_failure_digest is not null) then return false; end if;
  ids:=array(select id from amux.app_api_environment_edges where
    p_environment in (caller_app_environment_id,target_app_environment_id)
    and (revoked_at is null or id=any(saved)) order by id for share);
  if cardinality(ids)=0 or (not bind_new and ids<>saved) then return false; end if;
  if p_failure_digest is not null then
    if o.lease_until is not null or o.request_hash is null or not (o.snapshot ? 'sourcePin')
      or not exists(select from amux.app_environment_deployments d
        where d.environment_id=p_environment and d.id=o.attempt_id and d.generation=o.generation
          and d.actor_id=o.actor_id and d.release_id is not null and d.git_sha=o.source_sha
          and d.config_ref is not distinct from (o.snapshot->>'configRevision')
          and ((o.state='deploying' and o.finished_at is null and d.status='running' and d.finished_at is null)
            or (o.state='failed' and o.finished_at is not null and d.status='failed'
              and d.finished_at is not null and d.error_code='finish')) for update)
    then return false; end if;
  elsif o.state='deploying' then
    if o.lease_until is not null or o.request_hash is null or not exists(
      select from amux.app_environment_deployments d where d.environment_id=p_environment and d.id=o.attempt_id
      and d.generation=o.generation and d.status='running' and d.release_id is not null)
    then return false; end if;
  elsif o.lease_until is null or o.lease_until<=clock_timestamp() then return false;
  end if;
  s:=amux.read_environment_snapshot(o.actor_id,p_app,p_environment);
  if (s @> '{"effectiveRole":"admin","lifecycle":"active","protected":false,"frozen":false}'
    and s->>'generation'=o.generation::text and s->>'bindingRevision'=o.binding_revision::text) is not true
    or not exists(select from amux.app_environments where id=p_environment and latest_attempt_id=o.attempt_id
      and current_deployment_id is distinct from o.attempt_id) then return false; end if;

  for edge in select * from amux.app_api_environment_edges where id=any(ids) order by id loop
    if not edge.scoped_projection then return false; end if;
    if edge.revoked_at is not null then
      if p_failure_digest is null or edge.current_request is not null or edge.confirmed_request is not null
        or o.finished_at<edge.revoked_at then return false; end if;
      revoked:=true;
    end if;
    c:=edge.caller_app_id; t:=edge.target_app_id; ce:=edge.caller_app_environment_id;
    te:=edge.target_app_environment_id; g:=edge.gateway_environment_id;
    if (p_app,p_environment) not in ((c,ce),(t,te)) or c=t
      or exists(select from amux.app_environment_operations where environment_id in (ce,te)
        and id<>o.id and finished_at is null)
      or exists(select from amux.environment_gateway_dependencies where app_id in (c,t))
      or exists(select from amux.app_environment_gateways h where h.app_id in (c,t)
        and not exists(select from amux.app_api_environment_edges x where x.id=any(ids)
          and x.gateway_environment_id=h.gateway_environment_id and (h.app_id,h.app_environment_id) in
            ((x.caller_app_id,x.caller_app_environment_id),(x.target_app_id,x.target_app_environment_id))))
    then return false; end if;
    caller:=amux.app_api_scoped_binding(g,c,ce,'caller');
    provider:=amux.app_api_scoped_binding(g,t,te,'provider');
    -- An admitted worker whose peer was frozen lost its binding. Preserve
    -- B1's stale-fence response. A fresh admission still checks policy first.
    if not bind_new and (caller is null or provider is null) then return false; end if;
    facts:=amux.app_api_resolve_environment_edge(edge.actor_id,c,ce,t,te,edge.operation_id,edge.method,edge.path);
    if (facts->>'teamId',facts->>'gatewayEnvironmentId',facts->>'routeId',facts->>'bindingVersion')
       is distinct from (edge.team_id::text,g::text,edge.initial_scope->>'routeId',edge.initial_scope->>'bindingVersion')
      or array(select gateway_environment_id from amux.app_api_scoped_placements where app_id=c and app_environment_id=ce
        intersect select gateway_environment_id from amux.app_api_scoped_placements where app_id=t and app_environment_id=te)
        is distinct from array[g] then return false; end if;
    if caller is null or provider is null then return false; end if;
    facts:=facts||jsonb_build_object('grantActorId',edge.actor_id,'callerIdentity',caller,'providerIdentity',provider);
    if bind_new then
      batch:=batch||jsonb_build_object(edge.id::text,facts);
    elsif not exists(select from amux.app_api_deploy_scopes d where d.operation_id=o.id and d.edge_id=edge.id
      and (d.app_id,d.environment_id,d.gateway_environment_id,d.actor_id,d.generation,d.binding_revision,
        d.attempt_id,d.begin_hash,d.approved_scope)=(o.app_id,o.environment_id,g,o.actor_id,o.generation,
        o.binding_revision,o.attempt_id,o.begin_hash,facts)) then return false;
    end if;
  end loop;
  if bind_new then
    insert into amux.app_api_deploy_scopes(operation_id,app_id,environment_id,edge_id,gateway_environment_id,
      actor_id,generation,binding_revision,attempt_id,begin_hash,approved_scope)
      select o.id,o.app_id,o.environment_id,key::uuid,(value->>'gatewayEnvironmentId')::uuid,
        o.actor_id,o.generation,o.binding_revision,o.attempt_id,o.begin_hash,value from jsonb_each(batch);
  end if;
  -- A settled failure is replayable even when no grant was revoked.
  -- First-time unrevoked failures still go through the original fence.
  return (o.finished_at is not null and p_failure_digest is not null)
    or revoked=(p_failure_digest is not null);
end $$;
revoke all on function amux.app_api_b1_check(uuid,uuid,text,uuid,text,boolean)
  from public,anon,authenticated,service_role;

create function amux.app_api_b1_scope_allowed(p_app uuid,p_environment uuid,p_action text,p_operation uuid)
returns boolean language sql security definer set search_path=pg_catalog as $$
  select amux.app_api_b1_check(p_app,p_environment,p_action,p_operation,null,true)
$$;
create function amux.app_api_b1_scope_allowed(p_app uuid,p_environment uuid,p_action text,p_operation uuid,
  p_failure_digest text)
returns boolean language sql security definer set search_path=pg_catalog as $$
  select amux.app_api_b1_check(p_app,p_environment,p_action,p_operation,p_failure_digest,false)
$$;
revoke all on function amux.app_api_b1_lock(uuid,uuid),amux.app_api_b1_scope_allowed(uuid,uuid,text,uuid),
  amux.app_api_b1_scope_allowed(uuid,uuid,text,uuid,text) from public,anon,authenticated,service_role;
do $owners$
declare r name;
begin
  for r in select distinct pg_get_userbyid(proowner) from pg_proc where oid in
    ('amux.environment_operation(uuid,uuid,uuid,text,jsonb)'::regprocedure,
     'amux.assert_environment_fence(uuid,uuid,uuid,bigint)'::regprocedure) loop
    if r in ('anon','authenticated','service_role') then raise exception 'unexpected_b1_owner'; end if;
    execute format('grant execute on function amux.app_api_b1_lock(uuid,uuid),
      amux.app_api_b1_scope_allowed(uuid,uuid,text,uuid),amux.app_api_b1_scope_allowed(uuid,uuid,text,uuid,text) to %I',r);
  end loop;
end $owners$;
