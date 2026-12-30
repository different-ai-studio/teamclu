-- Inventory only. A legacy row is never authority to deploy, mint a key,
-- migrate traffic or switch the mutable default. Missing A1 evidence stays visible.
create view amux.app_api_apig_legacy as
with inventory as (
  select 'caller' kind,id legacy_id,environment_id gateway_environment_id,app_id,
    app_environment_id env,null::boolean enabled,null::text method,null::text path
    from amux.app_api_callers
  union all
  select 'route',id,environment_id,target_app_id,target_app_environment_id,enabled,method,path
    from amux.app_api_stage_one_routes
)
select i.kind,i.legacy_id,i.gateway_environment_id,i.app_id,m.initial_environment_id app_environment_id,
  i.enabled,i.gateway_environment_id||':'||m.initial_environment_id||':'||i.method||':'||i.path route_key,
  case when m.initial_environment_id is null then 'unresolved_initial_environment' end difference
from inventory i left join amux.app_environment_migrations m
  on m.app_id=i.app_id and m.initial_environment_id=i.env and m.phase='active';
revoke all on amux.app_api_apig_legacy from public,anon,authenticated,service_role;

-- Only the platform can register an instance. Never infer it from a name.
create table amux.app_api_apig_gateways (
  gateway_environment_id uuid primary key references amux.app_api_environments(id),
  instance_id text not null unique check(instance_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  account_id text not null check(account_id ~ '^[1-9][0-9]{0,19}$'),
  region text not null check(region='cn-hangzhou'),
  apig_environment_id text not null check(apig_environment_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  http_api_id text not null check(http_api_id ~ '^[A-Za-z0-9_-]{1,128}$')
);
create function amux.app_api_apig_pin_gateway() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  raise exception 'immutable_apig_instance' using errcode='23514';
end $$;
revoke all on function amux.app_api_apig_pin_gateway() from public,anon,authenticated,service_role;
create trigger apig_instance_pin before update on amux.app_api_apig_gateways
  for each row when (new is distinct from old) execute function amux.app_api_apig_pin_gateway();

create table amux.app_api_apig_consumers (
  gateway_environment_id uuid references amux.app_api_apig_gateways,
  caller_environment_id uuid,
  consumer_id text check(consumer_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  primary key(gateway_environment_id,caller_environment_id),
  unique(gateway_environment_id,consumer_id)
);
create table amux.app_api_apig_services (
  gateway_environment_id uuid references amux.app_api_apig_gateways,
  target_environment_id uuid,
  service_id text check(service_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  primary key(gateway_environment_id,target_environment_id),
  unique(gateway_environment_id,service_id)
);
create table amux.app_api_apig_routes (
  gateway_environment_id uuid,target_environment_id uuid,method text not null,path text not null,
  route_key text generated always as
    (gateway_environment_id::text||':'||target_environment_id::text||':'||method||':'||path) stored,
  -- Route updates can finish independently during a target release.
  bound_service_id text check(bound_service_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  bound_qualifier text check(bound_qualifier ~ '^[1-9][0-9]{0,19}$'),
  -- A leased grant can change APIG even when the worker loses its ACK.
  pending_qualifiers text[] not null default '{}' check(array_position(pending_qualifiers,null) is null),
  route_id text check(route_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  primary key(gateway_environment_id,target_environment_id,method,path),
  foreign key(gateway_environment_id,target_environment_id) references amux.app_api_apig_services,
  unique(gateway_environment_id,route_id)
);
-- Insert this marker immediately before prepare_environment_edge. The deferred
-- FK is checked at commit; only the grant RPC may write the marker.
create table amux.app_api_apig_rules (
  edge_id uuid primary key references amux.app_api_environment_edges deferrable initially deferred,
  gateway_environment_id uuid not null,caller_environment_id uuid not null,target_environment_id uuid not null,
  method text not null,path text not null,reservation_id uuid not null,
  withdrawal_consumer_id text,
  rule_id text check(rule_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  revision bigint not null default 1 check(revision>0),
  foreign key(gateway_environment_id,caller_environment_id) references amux.app_api_apig_consumers,
  foreign key(gateway_environment_id,target_environment_id,method,path) references amux.app_api_apig_routes,
  unique(gateway_environment_id,rule_id)
);

-- Kong unconditionally supersedes every queued/running app_api_jobs row
-- for a gateway and owns its generation. Reuse its lease and retry schema in
-- an isolated relation, with generation scoped to a single edge revision.
create table amux.app_api_apig_jobs (
  like amux.app_api_jobs including defaults including constraints,
  edge_id uuid not null references amux.app_api_apig_rules,
  withdrawal boolean not null, context jsonb,
  acknowledged_at timestamptz, recheck_after timestamptz, interrupted boolean not null default false,
  primary key(id),unique(edge_id,generation)
);
create index apig_pending on amux.app_api_apig_jobs(environment_id,withdrawal desc,created_at)
  where state in ('queued','running');
alter table amux.app_api_apig_gateways enable row level security;
alter table amux.app_api_apig_consumers enable row level security;
alter table amux.app_api_apig_services enable row level security;
alter table amux.app_api_apig_routes enable row level security;
alter table amux.app_api_apig_rules enable row level security;
alter table amux.app_api_apig_jobs enable row level security;
revoke all on amux.app_api_apig_gateways,amux.app_api_apig_consumers,amux.app_api_apig_services,
  amux.app_api_apig_routes,amux.app_api_apig_rules,amux.app_api_apig_jobs from public,anon,authenticated,service_role;

-- Runs after scoped_edge_classification but before the AFTER INSERT queue.
-- Never accept a legacy proof on this executor, even if both identities exist.
create function amux.app_api_apig_classify() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_api_apig_rules where edge_id=new.id) then
    new.scoped_projection:=false;
    if new.current_request is not null or new.confirmed_request is not null then
      raise exception 'apig_proof_required' using errcode='PT409';
    end if;
  elsif tg_op='INSERT' and new.scoped_projection and exists(
    select from amux.app_api_apig_consumers where gateway_environment_id=new.gateway_environment_id
      and caller_environment_id=new.caller_app_environment_id)
  then raise exception 'apig_identity_reserved' using errcode='PT409';
  end if;
  return new;
end $$;
create trigger scoped_edge_classification_apig before insert or update on amux.app_api_environment_edges
  for each row execute function amux.app_api_apig_classify();

-- All existing revoke paths fence the lease atomically, including when a
-- deployment has disappeared. No caller credential or shared route is deleted.
create function amux.app_api_apig_enqueue() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare rev bigint;
begin
  if tg_op='UPDATE' then
    if old.revoked_at is not null or new.revoked_at is null then return new; end if;
    update amux.app_api_apig_rules set revision=revision+1,
      withdrawal_consumer_id=(select consumer_id from amux.app_api_apig_consumers
        where gateway_environment_id=new.gateway_environment_id and caller_environment_id=new.caller_app_environment_id)
      where edge_id=new.id returning revision into rev;
    if not found then return new; end if;
    update amux.app_api_apig_jobs set state='superseded',lease_token=null,lease_until=null,lease_owner=null,
      recheck_after=case when interrupted or state='running'
        then greatest(clock_timestamp(),lease_until)+interval '10 seconds' end
      where edge_id=new.id and not withdrawal and (state in ('queued','running') or interrupted);
  else
    select revision into rev from amux.app_api_apig_rules where edge_id=new.id;
    if not found then return new; end if;
  end if;
  insert into amux.app_api_apig_jobs(environment_id,team_id,app_id,generation,edge_id,withdrawal)
    values(new.gateway_environment_id,new.team_id,new.target_app_id,rev,new.id,new.revoked_at is not null);
  return new;
end $$;
create trigger apig_edge_queue after insert or update of revoked_at on amux.app_api_environment_edges
  for each row execute function amux.app_api_apig_enqueue();
revoke all on function amux.app_api_apig_classify(),amux.app_api_apig_enqueue()
  from public,anon,authenticated,service_role;

-- Match the exact caller and endpoint across gateway generations. An
-- operation can be retired and recreated under a different operation ID.
-- A prior scoped edge can still be reachable after its intent was withdrawn.
-- Its original revoke already enqueued the fenced Kong snapshot. Use the
-- existing denial worker, never infer absence from placement or a flag.
create function amux.app_api_apig_old_entries_clear(p_edge uuid)
returns boolean language sql stable security definer set search_path=pg_catalog as $$
 select e.revoked_at is not null and not exists(
   select from amux.app_api_environment_edges prior
   where prior.scoped_projection and
     (prior.team_id,prior.caller_app_id,prior.caller_app_environment_id,
      prior.target_app_id,prior.target_app_environment_id,prior.method,prior.path)
     =(e.team_id,e.caller_app_id,e.caller_app_environment_id,
       e.target_app_id,e.target_app_environment_id,e.method,e.path)
     -- The old manifest records an attempt before handing the worker
     -- any publishable material. A lost ACK still leaves that attempt.
     and (prior.revoked_at is null or (
       exists(select from amux.app_api_environment_edge_attempts a where a.edge_id=prior.id)
       and not exists(
         select from amux.app_api_b1_denials d where d.edge_id=prior.id
           and amux.app_api_b1_denial_challenges(prior.gateway_environment_id,prior.id)=jsonb_build_array(d.challenge)))))
   -- App-level identities cannot coexist with scoped issuance. If inventory
   -- nevertheless overlaps, do not mutate an independently managed route or
   -- claim success without an unambiguous migration and withdrawal record.
   and not exists(
     select from amux.app_api_stage_one_routes r join amux.environment_gateway_dependencies c
       on c.environment_id=r.environment_id and c.role='caller' and c.app_id=e.caller_app_id
     where (r.team_id,r.target_app_id,r.method,r.path)=(e.team_id,e.target_app_id,e.method,e.path)
       and (r.target_app_environment_id=e.target_app_environment_id or r.target_app_environment_id is null)
       and (c.app_environment_id=e.caller_app_environment_id or c.app_environment_id is null))
 from amux.app_api_environment_edges e join amux.app_api_apig_rules r on r.edge_id=e.id where e.id=p_edge
$$;
revoke all on function amux.app_api_apig_old_entries_clear(uuid) from public,anon,authenticated,service_role;

-- p_gateway is the trusted AAD pin used to seal the candidate, never a
-- routing choice. Resolve both placement sets and authorize under B1 locks.
create function amux.app_api_apig_grant(p_actor uuid,p_caller uuid,p_ce uuid,p_target uuid,p_te uuid,
  p_op uuid,p_method text,p_path text,p_request uuid,p_gateway uuid,p_secret uuid,p_ciphertext text)
returns uuid language plpgsql security definer set search_path=pg_catalog as $$
declare placement jsonb; scope jsonb; rid uuid;
begin
  placement:=amux.app_api_scoped_placement(p_actor,p_caller,p_ce,p_target,p_te,p_op,p_method,p_path);
  scope:=amux.app_api_bootstrap_environment_edge(p_actor,p_caller,p_ce,p_target,p_te,p_op,p_method,p_path,
    array(select jsonb_array_elements_text(placement#>'{caller,gatewayEnvironmentIds}'))::uuid[],
    array(select jsonb_array_elements_text(placement#>'{target,gatewayEnvironmentIds}'))::uuid[]);
  -- C1 refuses deploy and rollback for an entire app with gateway bindings.
  -- Mirror that scope under the bootstrap locks, including sibling environments.
  if row_security_active('amux.app_environment_fc_state'::regclass)
    or exists(select from amux.app_environment_fc_state where app_id in (p_caller,p_target))
  then raise exception 'apig_versioned_app' using errcode='PT409'; end if;
  if p_gateway is distinct from (scope->>'gatewayEnvironmentId')::uuid or not exists(
    select from amux.app_api_apig_gateways where gateway_environment_id=p_gateway for share)
  then raise exception 'apig_gateway_unavailable' using errcode='PT409'; end if;
  if p_request is null or exists(select from amux.app_api_environment_edges where id=p_request)
    and not exists(select from amux.app_api_apig_rules where edge_id=p_request)
  then raise exception 'edge_conflict' using errcode='PT409'; end if;
  -- Do not allow a prior late withdrawal to affect a re-grant.
  if exists(select from amux.app_api_apig_rules r join amux.app_api_apig_jobs j
      on j.edge_id=r.edge_id and j.generation=r.revision
      where (r.gateway_environment_id,r.caller_environment_id,r.target_environment_id,r.method,r.path)
        =(p_gateway,p_ce,p_te,p_method,p_path) and j.withdrawal
        and (j.state<>'succeeded' or amux.app_api_apig_old_entries_clear(j.edge_id) is not true
          or exists(select from amux.app_api_apig_jobs prior
          where prior.edge_id=j.edge_id and not prior.withdrawal and prior.recheck_after is not null)))
  then raise exception 'apig_withdrawal_pending' using errcode='PT409'; end if;
  -- Even an unprovisioned Kong edge could later pick up this identity.
  if exists(select from amux.app_api_environment_edges
      where gateway_environment_id=p_gateway and caller_app_environment_id=p_ce
        and scoped_projection and revoked_at is null)
    then raise exception 'apig_legacy_edge' using errcode='PT409'; end if;
  -- Never turn an existing Kong Basic secret into an APIG Key. Only a
  -- reservation that was minted by an earlier APIG intent may be reused.
  if exists(select from amux.app_api_environment_identities i
    where (i.environment_id,i.app_id,i.app_environment_id,i.role)=(p_gateway,p_caller,p_ce,'caller')
      and not exists(select from amux.app_api_apig_rules r where r.reservation_id=i.reservation_id))
    then raise exception 'apig_legacy_identity' using errcode='PT409'; end if;
  -- A2 sealV2 envelope for a 32-byte, base64url-encoded random key.
  if (p_ciphertext ~ '^[A-Za-z0-9+/]{95}=$') is not true then
    raise exception 'invalid_sealed_candidate' using errcode='PT409';
  end if;
  rid:=amux.app_api_issue_environment_caller(p_gateway,p_caller,p_ce,(scope->>'callerGeneration')::bigint,
    p_request,p_secret,p_ciphertext);
  insert into amux.app_api_apig_consumers(gateway_environment_id,caller_environment_id)
    values(p_gateway,p_ce) on conflict do nothing;
  insert into amux.app_api_apig_services(gateway_environment_id,target_environment_id)
    values(p_gateway,p_te) on conflict do nothing;
  insert into amux.app_api_apig_routes(gateway_environment_id,target_environment_id,method,path)
    values(p_gateway,p_te,p_method,p_path) on conflict do nothing;
  insert into amux.app_api_apig_rules(edge_id,gateway_environment_id,caller_environment_id,target_environment_id,
    method,path,reservation_id) values(p_request,p_gateway,p_ce,p_te,p_method,p_path,rid) on conflict do nothing;
  -- Re-read after staging so a retry sees the same binding revision.
  scope:=amux.app_api_resolve_environment_edge(p_actor,p_caller,p_ce,p_target,p_te,p_op,p_method,p_path);
  return amux.app_api_prepare_environment_edge(p_actor,p_caller,p_ce,p_target,p_te,p_op,p_method,p_path,scope,p_request);
end $$;
revoke all on function amux.app_api_apig_grant(uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid,uuid,uuid,text)
  from public,anon,authenticated,service_role;
grant execute on function amux.app_api_apig_grant(uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid,uuid,uuid,text)
  to service_role;
