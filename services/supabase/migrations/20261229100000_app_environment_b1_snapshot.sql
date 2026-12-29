create table amux.app_environment_gateways (
  app_id uuid not null,
  app_environment_id uuid not null,
  gateway_environment_id uuid not null references amux.app_api_environments(id),
  primary key(app_id,app_environment_id,gateway_environment_id),
  foreign key(app_id,app_environment_id) references amux.app_environments(app_id,id) on delete cascade
);
create index app_environment_gateway_lookup on amux.app_environment_gateways(gateway_environment_id);
create table amux.app_environment_gateway_audit (
  app_id uuid not null, app_environment_id uuid not null, gateway_environment_id uuid not null,
  removed_at timestamptz not null default clock_timestamp(), removed_by name not null default session_user
);
alter table amux.app_environment_gateways enable row level security;
alter table amux.app_environment_gateway_audit enable row level security;
revoke all on amux.app_environment_gateways,amux.app_environment_gateway_audit from public,anon,authenticated,service_role;
grant select on amux.app_environment_gateways,amux.app_environment_gateway_audit to service_role;

-- Old environment_id is always a gateway ID. A caller or route alone is
-- evidence of a dependency, never evidence of a verified association.
create view amux.environment_gateway_dependencies as
  select app_id,app_environment_id,environment_id,role from amux.app_api_enrollments
  union all select app_id,app_environment_id,environment_id,'caller' from amux.app_api_callers
  union all select app_id,app_environment_id,environment_id,'provider' from amux.app_api_signing_keys
  union all select target_app_id,target_app_environment_id,environment_id,'provider' from amux.app_api_stage_one_routes
  union all select c.caller_app_id,c.caller_app_environment_id,r.environment_id,'caller'
    from amux.app_api_stage_one_route_callers c join amux.app_api_stage_one_routes r on r.id=c.route_id;
revoke all on amux.environment_gateway_dependencies from public,anon,authenticated,service_role;

-- Also check after installation: the legacy writer can still create an
-- enrollment, but cannot silently opt an app into B1. Reconciliation belongs
-- to the joint cutover. A mismatch freezes this app's API facts only.
create function amux.environment_gateway_conflict(aid uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(
    select from amux.environment_gateway_dependencies d
    where d.app_id=aid and (d.app_environment_id is distinct from amux.initial_app_environment(aid)
      or d.app_environment_id is null or not exists(
        select from amux.app_api_enrollments n where n.app_id=aid and n.app_environment_id=d.app_environment_id
          and n.environment_id=d.environment_id and n.role=d.role and n.state='ready')))
$$;
revoke all on function amux.environment_gateway_conflict(uuid) from public,anon,authenticated,service_role;

insert into amux.app_environment_gateways
select distinct n.app_id,n.app_environment_id,n.environment_id from amux.app_api_enrollments n
join amux.app_environment_migrations m on m.app_id=n.app_id and m.initial_environment_id=n.app_environment_id
where n.state='ready' and not amux.environment_gateway_conflict(n.app_id);

-- Acquire all app locks before any environment lock. Writers arriving with
-- child locks use NOWAIT to abort on contention instead of inverting order.
create function amux.lock_environment_snapshots(app_ids uuid[],env_ids uuid[])
returns void language plpgsql security definer set search_path=pg_catalog as $$
begin
  if cardinality(app_ids) is distinct from cardinality(env_ids) or coalesce(cardinality(app_ids),0)=0
     or exists(select from unnest(app_ids,env_ids) p(a,e) where a is null or e is null) then
    raise exception 'invalid_environment_pair' using errcode='PT404';
  end if;
  perform from amux.apps where id=any(app_ids) order by id for no key update;
  perform from amux.app_environments where (app_id,id) in (select * from unnest(app_ids,env_ids))
    order by id for no key update;
  if exists(select from unnest(app_ids,env_ids) p(a,e) where not exists(
      select from amux.app_environments where app_id=p.a and id=p.e)) then
    raise exception 'invalid_environment_pair' using errcode='PT404';
  end if;
end $$;

create function amux.bump_environment_bindings(aids uuid[],eid uuid default null)
returns void language plpgsql set search_path=pg_catalog as $$
declare targets uuid[];
begin
  -- A1 emergency stops have no thaw. Never obstruct identity revocations
  -- on other apps by trying to mutate a stopped application's rows.
  select array_agg(distinct aid) into targets from unnest(aids) aid
    where exists(select from amux.apps where id=aid)
    and exists(select from amux.app_environment_migrations where app_id=aid and phase='active')
    and not coalesce((select frozen from amux.app_environment_cutovers
      where app_id=aid order by generation desc limit 1),false);
  if targets is null then return; end if;
  perform from amux.apps where id=any(targets) order by id for no key update nowait;
  perform from amux.app_environments where app_id=any(targets) and (eid is null or id=eid)
    order by id for no key update nowait;
  update amux.app_environments set binding_revision=binding_revision+1
    where app_id=any(targets) and (eid is null or id=eid);
end $$;
revoke all on function amux.bump_environment_bindings(uuid[],uuid) from public,anon,authenticated,service_role;

create function amux.environment_policy_revision() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  if new.binding_revision<old.binding_revision then
    raise exception 'binding_revision_regression' using errcode='23514';
  end if;
  if (new.branch,new.frozen,new.protected,new.lifecycle) is distinct from
     (old.branch,old.frozen,old.protected,old.lifecycle) then
    new.binding_revision:=old.binding_revision+1;
  end if;
  return new;
end $$;
create trigger environment_policy_revision before update on amux.app_environments
  for each row execute function amux.environment_policy_revision();

create function amux.environment_access_revision() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare aids uuid[]; users uuid[];
begin
  case tg_table_name
    when 'apps' then aids:=array[old.id,new.id];
    when 'app_delegations' then users:=array[old.principal_user_id,new.principal_user_id];
    when 'actors' then users:=array[old.user_id,new.user_id];
    when 'members','agents' then
      users:=array(select user_id from amux.actors where id in (old.id,new.id));
    when 'app_api_stage_one_routes' then aids:=array[old.target_app_id,new.target_app_id];
    when 'app_api_stage_one_route_callers' then aids:=array[old.caller_app_id,new.caller_app_id];
    else aids:=array[old.app_id,new.app_id];
  end case;
  if users is not null then
    -- A native delegate need not hold any direct grant. Follow the same
    -- single hop as effective_environment_role when its identity changes.
    if tg_table_name<>'app_delegations' then
      users:=users||array(select principal_user_id from amux.app_delegations where delegate_user_id=any(users));
    end if;
    aids:=array(select id from amux.apps where created_by_user_id=any(users)
      union select app_id from amux.app_grants where principal_user_id=any(users));
  end if;
  perform amux.bump_environment_bindings(aids);
  return coalesce(new,old);
end $$;
revoke all on function amux.environment_access_revision() from public,anon,authenticated,service_role;

-- The permission RPC already advances the specific environment. Cascading
-- removal of overrides is covered by the member trigger, including native grants.
create trigger binding_access after insert or delete or update of app_id,member_id,permission_level
  on amux.app_member_access for each row execute function amux.environment_access_revision();
create trigger binding_access after insert or delete or update of app_id,principal_user_id,legacy_member_id,level
  on amux.app_grants for each row execute function amux.environment_access_revision();
create trigger binding_access after insert or delete or update of principal_user_id,delegate_user_id,source_agent_id
  on amux.app_delegations for each row execute function amux.environment_access_revision();
create trigger binding_access after update of created_by_user_id,team_id on amux.apps
  for each row when ((old.created_by_user_id,old.team_id) is distinct from (new.created_by_user_id,new.team_id))
  execute function amux.environment_access_revision();
create trigger binding_access after insert or delete or update of user_id,team_id on amux.actors
  for each row execute function amux.environment_access_revision();
create trigger binding_access after insert or delete or update of status on amux.members
  for each row execute function amux.environment_access_revision();
create trigger binding_access after insert or delete or update of status,owner_member_id on amux.agents
  for each row execute function amux.environment_access_revision();
-- Serialize changes to evidence which can freeze or unfreeze a snapshot.
create trigger binding_access after insert or delete or update of app_id,app_environment_id,state,role
  on amux.app_api_enrollments for each row execute function amux.environment_access_revision();
create trigger binding_access after insert or delete or update of app_id,app_environment_id
  on amux.app_api_callers for each row execute function amux.environment_access_revision();
create trigger binding_access after insert or delete or update of app_id,app_environment_id
  on amux.app_api_signing_keys for each row execute function amux.environment_access_revision();
create trigger binding_access after insert or delete or update of target_app_id,target_app_environment_id
  on amux.app_api_stage_one_routes for each row execute function amux.environment_access_revision();
create trigger binding_access after insert or delete or update of caller_app_id,caller_app_environment_id,route_id
  on amux.app_api_stage_one_route_callers for each row execute function amux.environment_access_revision();

create function amux.environment_gateway_revision() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='UPDATE' then raise exception 'immutable_gateway_association' using errcode='23514'; end if;
  if tg_op='DELETE' then
    if exists(select from amux.apps where id=old.app_id) and
      exists(select from amux.environment_gateway_dependencies
        where app_id=old.app_id and environment_id=old.gateway_environment_id) then
      raise exception 'gateway_in_use' using errcode='23503';
    end if;
    insert into amux.app_environment_gateway_audit(app_id,app_environment_id,gateway_environment_id)
      values(old.app_id,old.app_environment_id,old.gateway_environment_id);
  end if;
  perform amux.bump_environment_bindings(array[coalesce(new.app_id,old.app_id)],coalesce(new.app_environment_id,old.app_environment_id));
  return coalesce(new,old);
end $$;
revoke all on function amux.environment_gateway_revision() from public,anon,authenticated,service_role;
create trigger gateway_revision after insert or update or delete on amux.app_environment_gateways
  for each row execute function amux.environment_gateway_revision();

create function amux.read_environment_snapshot(actor_id uuid,aid uuid,eid uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; tid uuid; gateways uuid[]; stopped boolean;
begin
  perform amux.lock_environment_snapshots(array[aid],array[eid]);
  -- The A1 switch already advances generation on both activation and revert.
  select a.team_id into tid from amux.apps a join amux.actors x on x.team_id=a.team_id
    join amux.app_environment_migrations m on m.app_id=a.id and m.phase='active'
    where a.id=aid and x.id=actor_id and x.user_id is not null and
      (exists(select from amux.members where id=x.id and status='active') or
       exists(select from amux.agents where id=x.id and status='active'));
  if not found then raise exception 'invalid_environment_pair' using errcode='PT404'; end if;
  select * into strict e from amux.app_environments where app_id=aid and id=eid;
  if e.lifecycle not in ('provisioning','active','recycled','purging','purged') then
    raise exception 'unknown_lifecycle' using errcode='PT409';
  end if;
  -- A retained migration link cannot authorize a withdrawn enrollment.
  gateways:=array(select g.gateway_environment_id from amux.app_environment_gateways g
    where g.app_id=aid and g.app_environment_id=eid and exists(
      select from amux.app_api_enrollments n where n.app_id=aid and n.app_environment_id=eid
      and n.environment_id=g.gateway_environment_id and n.state='ready')
    order by g.gateway_environment_id);
  -- A1's irreversible emergency stop preserves the original audit digest.
  -- Advance the effective revision without rewriting that frozen evidence.
  -- Lock the receipt itself: the stop bit does not update the app or
  -- environment rows. A pre-freeze REPEATABLE READ must fail with 40001.
  if (select frozen from amux.app_environment_cutovers where app_id=aid order by generation desc limit 1 for share) then
    e.binding_revision:=e.binding_revision+1;
    e.frozen:=true;
  end if;
  stopped:=e.frozen
    or exists(select from amux.app_lifecycle_operations where app_id=aid and kind='delete' and status<>'succeeded')
    or amux.environment_gateway_conflict(aid)
    or exists(select from amux.app_api_enrollments where app_id=aid and app_environment_id=eid
      and not (environment_id=any(gateways)));
  return jsonb_build_object('appId',aid,'appEnvironmentId',eid,'teamId',tid,
    'effectiveRole',amux.effective_environment_role(actor_id,aid,eid),'lifecycle',e.lifecycle,
    'frozen',stopped,'protected',e.protected,'gatewayEnvironmentIds',gateways,
    'generation',e.generation::text,'bindingRevision',e.binding_revision::text,
    'currentDeploymentId',e.current_deployment_id,
    'revision',replace(jsonb_build_array(1,aid,eid,e.binding_revision::text,e.generation::text,
      e.current_deployment_id)::text,' ',''));
end $$;

create function amux.assert_snapshot_current(actor_id uuid,previous jsonb) returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if amux.read_environment_snapshot(actor_id,(previous->>'appId')::uuid,(previous->>'appEnvironmentId')::uuid)
    is distinct from previous then raise exception 'snapshot_stale' using errcode='PT409'; end if;
end $$;
revoke all on function amux.lock_environment_snapshots(uuid[],uuid[]),amux.read_environment_snapshot(uuid,uuid,uuid),
  amux.assert_snapshot_current(uuid,jsonb) from public,anon,authenticated;
grant execute on function amux.lock_environment_snapshots(uuid[],uuid[]),amux.read_environment_snapshot(uuid,uuid,uuid),
  amux.assert_snapshot_current(uuid,jsonb) to service_role;
