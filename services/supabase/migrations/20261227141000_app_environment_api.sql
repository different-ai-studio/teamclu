-- A1 joint migration. Deliberately requires the Stage 2B request/catalog ledger.
-- environment_id remains the shared gateway. Retained audit/job tombstones
-- (including deleted apps) must not acquire cascading FKs or be rewritten.
alter table amux.app_api_callers add column app_environment_id uuid,
  add foreign key(app_id,app_environment_id) references amux.app_environments(app_id,id);
alter table amux.app_api_signing_keys add column app_environment_id uuid,
  add foreign key(app_id,app_environment_id) references amux.app_environments(app_id,id);
alter table amux.app_api_enrollments add column app_environment_id uuid,
  add foreign key(app_id,app_environment_id) references amux.app_environments(app_id,id);
alter table amux.app_api_stage_one_deploy_receipts add column app_environment_id uuid,
  add foreign key(app_id,app_environment_id) references amux.app_environments(app_id,id);
alter table amux.app_api_stage_one_routes add column target_app_environment_id uuid,
  add foreign key(target_app_id,target_app_environment_id) references amux.app_environments(app_id,id),
  add unique(id,target_app_environment_id);
alter table amux.app_api_stage_one_route_callers
  add column caller_app_environment_id uuid, add column provider_app_environment_id uuid,
  add foreign key(caller_app_id,caller_app_environment_id) references amux.app_environments(app_id,id),
  add foreign key(route_id,provider_app_environment_id)
    references amux.app_api_stage_one_routes(id,target_app_environment_id),
  add check ((caller_app_environment_id is null)=(provider_app_environment_id is null));
alter table amux.app_api_requests
  add column caller_app_environment_id uuid, add column provider_app_environment_id uuid,
  add foreign key(caller_app_id,caller_app_environment_id) references amux.app_environments(app_id,id),
  add foreign key(target_app_id,provider_app_environment_id) references amux.app_environments(app_id,id),
  add check ((caller_app_environment_id is null)=(provider_app_environment_id is null));

-- Existing RPCs still supply only App IDs. Keep legacy-only writes intact;
-- never synthesize an environment from a gateway or either mutable default.
create function amux.api_fixed_environment(p_app uuid,p_team uuid,p_supplied uuid) returns uuid
language plpgsql stable set search_path=pg_catalog as $$
declare fixed uuid;
begin
  select m.initial_environment_id into fixed from amux.apps a
    left join amux.app_environment_migrations m on m.app_id=a.id
    where a.id=p_app and a.team_id=p_team and a.multi_environment_enabled_at is null;
  if not found or (p_supplied is not null and p_supplied is distinct from fixed) then
    raise exception 'api_environment_mismatch' using errcode='23514';
  end if;
  return fixed;
end $$;

create function amux.bind_api_fixed_environment() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare provider uuid; target uuid; caller uuid;
begin
  if tg_op='UPDATE' and tg_table_name<>'app_api_stage_one_route_callers' then
    if new.environment_id is distinct from old.environment_id then
      raise exception 'api_gateway_mismatch' using errcode='23514';
    end if;
  end if;
  if tg_table_name='app_api_stage_one_routes' then
    new.target_app_environment_id:=amux.api_fixed_environment(new.target_app_id,new.team_id,new.target_app_environment_id);
  elsif tg_table_name in ('app_api_stage_one_route_callers','app_api_requests') then
    if tg_table_name='app_api_stage_one_route_callers' then
      select target_app_id,target_app_environment_id into provider,target from amux.app_api_stage_one_routes
        where id=new.route_id and team_id=new.team_id;
      if not found then raise exception 'api_route_mismatch' using errcode='23503'; end if;
      perform amux.api_fixed_environment(provider,new.team_id,new.provider_app_environment_id);
      if not exists(select from amux.apps where id=new.caller_app_id and team_id=new.team_id) then
        raise exception 'api_team_mismatch' using errcode='23503';
      end if;
    else
      target:=amux.api_fixed_environment(new.target_app_id,new.team_id,new.provider_app_environment_id);
    end if;
    caller:=amux.api_fixed_environment(new.caller_app_id,new.team_id,new.caller_app_environment_id);
    if (caller is null)<>(target is null) then
      -- A shadow and a legacy endpoint can still use the old path. An active
      -- endpoint may never establish an unbound grant.
      if new.provider_app_environment_id is not null or new.caller_app_environment_id is not null
        or exists(select from amux.app_environment_migrations
          where phase='active' and initial_environment_id in (target,caller)) then
        raise exception 'api_peer_missing' using errcode='23514';
      end if;
      target:=null;
      caller:=null;
    end if;
    new.caller_app_environment_id:=caller;
    new.provider_app_environment_id:=target;
  else
    new.app_environment_id:=amux.api_fixed_environment(new.app_id,new.team_id,new.app_environment_id);
  end if;
  return new;
end $$;

do $$
declare tbl text;
begin
  foreach tbl in array array['app_api_callers','app_api_signing_keys','app_api_enrollments',
      'app_api_stage_one_deploy_receipts','app_api_stage_one_routes','app_api_stage_one_route_callers',
      'app_api_requests'] loop
    execute format('create trigger bind_api_environment before insert or update on amux.%I
                    for each row execute function amux.bind_api_fixed_environment()',tbl);
  end loop;
end $$;

create function amux.app_environment_api_evidence(p_app_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
declare
  ids uuid[]; gateways uuid[]; e amux.app_api_environments; source jsonb;
  edges jsonb:='[]'; ledger jsonb; staged boolean; verdict text:='ready';
begin
  with recursive links(a,b) as (
    select c.caller_app_id,r.target_app_id from amux.app_api_stage_one_routes r
      join amux.app_api_stage_one_route_callers c on c.route_id=r.id
    union select caller_app_id,target_app_id from amux.app_api_requests
  ), component(id) as (
    select p_app_id
    union select case when l.a=c.id then l.b else l.a end from component c join links l on c.id in (l.a,l.b)
  )
  select array_agg(id order by id) into ids from component;

  select array_agg(id order by id) into gateways from (
    select environment_id id from amux.app_api_stage_one_routes where target_app_id=any(ids)
    union select environment_id from amux.app_api_callers where app_id=any(ids)
    union select environment_id from amux.app_api_signing_keys where app_id=any(ids)
    union select environment_id from amux.app_api_enrollments where app_id=any(ids)
    union select environment_id from amux.app_api_requests where caller_app_id=any(ids)
    union select environment_id from amux.app_api_stage_one_deploy_receipts where app_id=any(ids)
    union select environment_id from amux.app_api_direct_routes where target_app_id=any(ids)
    union select environment_id from amux.app_api_jobs where app_id=any(ids) and state in ('queued','running')
  ) g;
  gateways:=coalesce(gateways,'{}');
  if exists(select from unnest(ids) i left join amux.apps a on a.id=i
      left join amux.app_links l on l.app_id=i and l.team_id=a.team_id
      left join amux.teams t on t.id=l.team_id and t.oid=a.org_id
      where t.id is null or a.multi_environment_enabled_at is not null)
    or exists(select from amux.app_api_requests q join amux.apps a on a.id in (q.caller_app_id,q.target_app_id)
      where q.caller_app_id=any(ids) and a.team_id<>q.team_id)
    or exists(select from amux.app_api_enrollments n
      left join amux.app_api_stage_one_deploy_receipts d on d.attempt_id=n.attempt_id
        and (d.app_id,d.team_id,d.environment_id)=(n.app_id,n.team_id,n.environment_id)
      where n.app_id=any(ids) and n.state='ready' and (d.attempt_id is null
        or (n.role='caller' and not exists(select from amux.app_api_callers c
          where c.id=d.caller_id and c.environment_id=n.environment_id and c.app_id=n.app_id
            and c.deployed_attempt_id=d.attempt_id and c.credential_revision=d.caller_revision))
        or (n.role='provider' and not exists(select from amux.app_api_signing_keys k
          where k.key_id=d.signing_key_id and k.app_id=n.app_id and k.environment_id=n.environment_id
            and k.deployed_attempt_id=d.attempt_id and k.revision=d.signing_key_revision))))
    or exists(select from amux.app_api_operation_routes x join amux.app_api_operations o on o.id=x.operation_id
      join amux.app_api_stage_one_routes r on r.id=x.route_id
      where (r.target_app_id=any(ids) or o.app_id=any(ids))
        and (x.environment_id,o.app_id,o.method,o.path)<>(r.environment_id,r.target_app_id,r.method,r.path))
    then verdict:='block';
  elsif exists(select from unnest(ids) i left join amux.app_environment_migrations m on m.app_id=i
      where m.app_id is null or m.phase='legacy')
    or exists(select from amux.app_api_requests q left join amux.app_api_request_items i on i.request_id=q.id
      where q.caller_app_id=any(ids) and (q.status='pending' or i.status='pending'))
    or exists(select from amux.app_api_key_jobs where app_id=any(ids))
    or exists(select from amux.app_api_jobs where environment_id=any(gateways) and state in ('queued','running'))
    or exists(select from amux.app_api_enrollments where app_id=any(ids)
      and state in ('provisioning_key','waiting_projection','waiting_deploy','verifying'))
    or exists(select from amux.app_api_operations where app_id=any(ids) and retiring_at is not null and retired_at is null)
    then verdict:='wait';
  end if;

  for e in select * from amux.app_api_environments where id=any(gateways) order by id loop
    if e.direct_write_hash is not null or e.applied_generation<>e.generation then
      if verdict='ready' then verdict:='wait'; end if;
      continue;
    end if;
    if exists(select from amux.app_api_stage_one_routes r where r.environment_id=e.id and r.target_app_id=any(ids)
        and r.desired_generation>e.applied_generation)
      or ((e.generation>0 or exists(select from amux.app_api_stage_one_routes where environment_id=e.id))
        and not exists(select from amux.app_api_gateway_releases g join amux.app_api_jobs j
          on j.id=g.job_id and j.environment_id=g.environment_id and j.generation=g.generation
          where e.stage_one_publisher_managed and g.environment_id=e.id and g.generation=e.applied_generation
            and j.state='succeeded' and j.publisher_snapshot_hash=g.snapshot_hash and j.stage_one_publisher_owned
            and j.publisher_ack_lease_fingerprint is not null and g.publisher_instance='cloud-api-direct-v1'
            and g.direct_routes_hash is not null)) then
      verdict:='block';
    end if;
    -- Stage 2B may publish a strict subset. Compare the actual target and
    -- callers hashes, including unexpected extra routes. Never emit source.
    source:=amux.app_api_stage_one_publisher_source(e.id,e.generation);
    if exists(
      select from (select * from amux.app_api_direct_routes where environment_id=e.id and target_app_id=any(ids)) d
      full join (select t from jsonb_array_elements(source->'routes') t where (t->>'targetAppId')::uuid=any(ids)) s
        on d.target_app_id=(t->>'targetAppId')::uuid and d.method=t->>'method' and d.path=t->>'path'
      where t is null or d.target_app_id is null or d.generation<>e.applied_generation
        or d.callers_hash<>sha256(convert_to((t->'callerAppIds')::text,'UTF8'))
        or d.target_hash is distinct from amux.app_api_target_hash(source,d.target_app_id)
    ) then verdict:='block'; end if;

    edges:=edges || coalesce((select jsonb_agg(jsonb_build_object(
      'routeId',r.id,'gatewayId',e.id,'providerAppId',r.target_app_id,'method',r.method,'path',r.path,'enabled',r.enabled,
      'intended',array(select caller_app_id from amux.app_api_stage_one_route_callers where route_id=r.id order by 1),
      'actual',coalesce(t->'callerAppIds','[]')))
      from amux.app_api_stage_one_routes r left join jsonb_array_elements(source->'routes') t
        on t->>'targetAppId'=r.target_app_id::text and t->>'method'=r.method and t->>'path'=r.path
      where r.environment_id=e.id and r.target_app_id=any(ids)),'[]');
  end loop;
  edges:=coalesce((select jsonb_agg(x order by x->>'routeId') from jsonb_array_elements(edges) x),'[]');

  select not exists(
    select from amux.app_api_stage_one_routes where target_app_id=any(ids) and target_app_environment_id is null
    union all select from amux.app_api_stage_one_route_callers where caller_app_id=any(ids) and caller_app_environment_id is null
    union all select from amux.app_api_requests where caller_app_id=any(ids) and caller_app_environment_id is null
    union all select from amux.app_api_callers where app_id=any(ids) and app_environment_id is null
    union all select from amux.app_api_signing_keys where app_id=any(ids) and app_environment_id is null
    union all select from amux.app_api_enrollments where app_id=any(ids) and app_environment_id is null
    union all select from amux.app_api_stage_one_deploy_receipts where app_id=any(ids) and app_environment_id is null
  ) into staged;

  -- Digest only. Do not expose receipt material, request content or key data.
  -- Exclude phase, mutable defaults and new projection columns so staging and
  -- sequential activation of the component preserve the readback revision.
  ledger:=jsonb_build_array(edges,
    array(select jsonb_build_array(i,amux.initial_app_environment(i),amux.app_environment_source_revision(i))
      from unnest(ids) i order by i),
    array(select to_jsonb(c)-'app_environment_id' from amux.app_api_callers c
      where app_id=any(ids) order by id),
    array(select to_jsonb(n)-'app_environment_id' from amux.app_api_enrollments n
      where app_id=any(ids) order by reservation_id),
    array(select to_jsonb(k)-'app_environment_id' from amux.app_api_signing_keys k
      where app_id=any(ids) order by environment_id,app_id),
    array(select to_jsonb(r)-'target_app_environment_id' from amux.app_api_stage_one_routes r
      where target_app_id=any(ids) order by id),
    array(select to_jsonb(d)-'app_environment_id' from amux.app_api_stage_one_deploy_receipts d
      where app_id=any(ids) order by operation_id),
    array(select to_jsonb(q)-'caller_app_environment_id'-'provider_app_environment_id' from amux.app_api_requests q
      where caller_app_id=any(ids) order by id),
    array(select to_jsonb(i) from amux.app_api_request_items i join amux.app_api_requests q on q.id=i.request_id
      where q.caller_app_id=any(ids) order by request_id,operation_id),
    array(select to_jsonb(x) from amux.app_api_operation_routes x join amux.app_api_operations o on o.id=x.operation_id
      where o.app_id=any(ids) order by x.operation_id,x.environment_id),
    array(select to_jsonb(g) from amux.app_api_gateway_releases g join amux.app_api_environments h
      on h.id=g.environment_id and h.applied_generation=g.generation where h.id=any(gateways) order by g.environment_id));
  return jsonb_build_object('appId',p_app_id,'appIds',ids,'gateways',gateways,'edges',edges,'staged',staged,
    'state',verdict,'revision',encode(sha256(convert_to(ledger::text,'UTF8')),'hex'));
end $$;

-- Ordered application locks plus short NOWAIT table locks prevent phantom
-- grants/requests during cutover. Contention aborts for retry, never sleeps
-- holding a conflicting publisher lock. No network calls in this transaction.
create function amux.lock_api_environment_edges(p_app_ids uuid[]) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare evidence jsonb; ids uuid[];
begin
  if cardinality(p_app_ids) is null or cardinality(p_app_ids)=0 or array_position(p_app_ids,null) is not null then
    raise exception 'api_component_incomplete';
  end if;
  select array_agg(i order by i) into ids from unnest(p_app_ids) i;
  perform from amux.apps where id=any(ids) order by id for update nowait;
  perform from amux.app_environment_migrations where app_id=any(ids) order by app_id for update nowait;
  lock table amux.app_api_environments,amux.app_api_stage_one_routes,amux.app_api_stage_one_route_callers,
    amux.app_api_requests,amux.app_api_request_items,amux.app_api_operation_routes,amux.app_api_operations,
    amux.app_api_signing_keys,amux.app_api_callers,amux.app_api_enrollments,amux.app_api_key_jobs,
    amux.app_api_stage_one_deploy_receipts,amux.app_api_jobs,amux.app_api_gateway_releases,
    amux.app_api_direct_routes,amux.app_secrets,amux.app_links in share row exclusive mode nowait;
  evidence:=amux.app_environment_api_evidence(ids[1]);
  if evidence->'appIds' is distinct from to_jsonb(ids) then raise exception 'api_component_incomplete'; end if;
  if evidence->>'state' is distinct from 'ready' then raise exception 'api_edges_unavailable'; end if;
  return evidence;
end $$;

create function amux.stage_api_environment_edges(p_app_ids uuid[]) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare evidence jsonb;
begin
  evidence:=amux.lock_api_environment_edges(p_app_ids);
  if exists(select from amux.app_environment_migrations where app_id=any(p_app_ids)
    and phase='shadow' and source_revision is distinct from amux.app_environment_source_revision(app_id))
    then raise exception 'api_revision_changed'; end if;
  -- Trigger computes fixed targets. No deployment, publication, credential
  -- or enabled column participates in these UPDATE target lists.
  update amux.app_api_stage_one_routes set target_app_environment_id=amux.initial_app_environment(target_app_id)
    where target_app_id=any(p_app_ids) and target_app_environment_id is null;
  update amux.app_api_stage_one_route_callers set caller_app_environment_id=amux.initial_app_environment(caller_app_id)
    where caller_app_id=any(p_app_ids) and caller_app_environment_id is null;
  update amux.app_api_requests set caller_app_environment_id=amux.initial_app_environment(caller_app_id)
    where caller_app_id=any(p_app_ids) and caller_app_environment_id is null;
  update amux.app_api_enrollments set app_environment_id=amux.initial_app_environment(app_id)
    where app_id=any(p_app_ids) and app_environment_id is null;
  update amux.app_api_callers set app_environment_id=amux.initial_app_environment(app_id)
    where app_id=any(p_app_ids) and app_environment_id is null;
  update amux.app_api_signing_keys set app_environment_id=amux.initial_app_environment(app_id)
    where app_id=any(p_app_ids) and app_environment_id is null;
  update amux.app_api_stage_one_deploy_receipts set app_environment_id=amux.initial_app_environment(app_id)
    where app_id=any(p_app_ids) and app_environment_id is null;
  if amux.app_environment_api_evidence((evidence->>'appId')::uuid) is distinct from
     evidence||'{"staged":true}'::jsonb then raise exception 'api_revision_changed'; end if;
end $$;

create function amux.assert_api_environment_edges(p_app_id uuid,p_revision text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare evidence jsonb;
begin
  evidence:=amux.lock_api_environment_edges(array(
    select x::uuid from jsonb_array_elements_text(amux.app_environment_api_evidence(p_app_id)->'appIds') x));
  if evidence->>'revision' is distinct from p_revision or evidence->>'staged' is distinct from 'true'
    then raise exception 'api_revision_changed'; end if;
end $$;

revoke all on function amux.api_fixed_environment(uuid,uuid,uuid),amux.bind_api_fixed_environment(),
  amux.lock_api_environment_edges(uuid[]),amux.app_environment_api_evidence(uuid),
  amux.stage_api_environment_edges(uuid[]),amux.assert_api_environment_edges(uuid,text)
  from public,anon,authenticated,service_role;
grant execute on function amux.app_environment_api_evidence(uuid),
  amux.stage_api_environment_edges(uuid[]),amux.assert_api_environment_edges(uuid,text) to service_role;
