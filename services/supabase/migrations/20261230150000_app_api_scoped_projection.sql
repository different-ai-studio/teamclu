-- Only new intents created against platform placements enter the controller.
-- Historical 4B.2 staging rows stay inert even if placement is added later.
alter table amux.app_api_environment_edges add column scoped_projection boolean not null default false;
create index app_api_active_scoped_edges on amux.app_api_environment_edges(gateway_environment_id,id)
  where scoped_projection and revoked_at is null;

create table amux.app_api_scoped_observations (
  request_id uuid not null references amux.app_api_environment_edge_attempts(request_id),
  side text not null check(side in ('caller','provider','gateway')),
  observed_at timestamptz not null default clock_timestamp(),
  snapshot_hash text check(snapshot_hash ~ '^[0-9a-f]{64}$'),
  serving_origin jsonb,
  primary key(request_id,side),
  check((side='gateway')=(serving_origin is not null)),
  check((side='gateway')=(snapshot_hash is not null))
);
create index app_api_scoped_origin_receipts on amux.app_api_scoped_observations
  (snapshot_hash,(serving_origin->>'attemptId')) where side='gateway';
alter table amux.app_api_scoped_observations enable row level security;
revoke all on amux.app_api_scoped_observations from public,anon,authenticated,service_role;

-- The caller already owns the B1 locks. Avoid app_api_enqueue's extra App
-- lock here. Like v1, supersede the lease but never clear a pending write.
create function amux.app_api_queue_scoped_gateway(gateway uuid,team uuid,app uuid)
returns void language plpgsql set search_path=pg_catalog as $$
declare g bigint;
begin
  update amux.app_api_environments set generation=generation+1 where id=gateway returning generation into strict g;
  update amux.app_api_jobs set state='superseded',lease_token=null,lease_owner=null,lease_until=null
    where environment_id=gateway and state in ('queued','running');
  insert into amux.app_api_jobs(environment_id,team_id,app_id,generation) values(gateway,team,app,g);
  insert into amux.app_api_audit_events(environment_id,team_id,app_id,generation,event_code)
    values(gateway,team,app,g,'JOB_QUEUED');
end $$;

-- A legacy change may supersede a queued scoped withdrawal. Carry the
-- requirement on every subsequent job, including after the last revocation.
alter table amux.app_api_jobs add column scoped_required boolean not null default false;
create index app_api_scoped_history on amux.app_api_environment_edges(gateway_environment_id)
  where scoped_projection;
create function amux.app_api_mark_scoped_job() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  new.scoped_required:=exists(select from amux.app_api_environment_edges
    where gateway_environment_id=new.environment_id and scoped_projection);
  return new;
end $$;
create trigger scoped_job_inventory before insert on amux.app_api_jobs
  for each row execute function amux.app_api_mark_scoped_job();
revoke all on function amux.app_api_mark_scoped_job() from public,anon,authenticated,service_role;

-- Never change an already prepared digest. A new admission mode after a
-- failed publication needs a new generation, under the current writer fence.
create function amux.app_api_requeue_scoped_projection(p_gateway uuid,p_generation bigint,
  p_job uuid,p_lease uuid,p_hash text) returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare j amux.app_api_jobs;
begin
  perform from amux.app_api_environments where id=p_gateway and generation=p_generation
    and direct_write_hash is null for update;
  if not found or p_hash is null or p_hash !~ '^[a-f0-9]{64}$' then return false; end if;
  select * into j from amux.app_api_jobs where id=p_job and environment_id=p_gateway
    and generation=p_generation and scoped_required and publisher_read_lease=p_lease
    and publisher_snapshot_hash<>p_hash and publisher_prepared_lease is null for update;
  if not found or not amux.app_api_stage_one_publisher_is_current(p_gateway,p_job,p_generation,p_lease)
    then return false; end if;
  perform amux.app_api_queue_scoped_gateway(p_gateway,j.team_id,j.app_id);
  return true;
end $$;
revoke all on function amux.app_api_requeue_scoped_projection(uuid,bigint,uuid,uuid,text) from public,anon,authenticated;
grant execute on function amux.app_api_requeue_scoped_projection(uuid,bigint,uuid,uuid,text) to service_role;

create function amux.app_api_classify_scoped_edge() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  new.scoped_projection:=exists(select from amux.app_api_scoped_placements c
      join amux.app_api_scoped_placements t using(gateway_environment_id)
      where c.gateway_environment_id=new.gateway_environment_id
        and c.app_environment_id=new.caller_app_environment_id and t.app_environment_id=new.target_app_environment_id);
  return new;
end $$;
create trigger scoped_edge_classification before insert on amux.app_api_environment_edges
  for each row execute function amux.app_api_classify_scoped_edge();

create function amux.app_api_queue_scoped_change() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare env uuid; gateway uuid; edge record;
begin
  case tg_table_name
    when 'app_api_environment_edges' then
      if new.scoped_projection then
        perform amux.app_api_queue_scoped_gateway(new.gateway_environment_id,new.team_id,new.target_app_id);
      end if;
      return new;
    when 'app_environments' then env:=new.id;
    when 'app_api_environment_identities' then
      env:=coalesce(new.app_environment_id,old.app_environment_id);
      gateway:=coalesce(new.environment_id,old.environment_id);
    when 'app_secrets' then
      select i.app_environment_id,i.environment_id into env,gateway from amux.app_api_environment_identities i
        where i.secret_id=new.id;
    when 'app_api_identity_retirements' then env:=new.app_environment_id; gateway:=new.gateway_environment_id;
  end case;
  for edge in select distinct on (gateway_environment_id) gateway_environment_id,team_id,target_app_id
    from amux.app_api_environment_edges where scoped_projection and revoked_at is null
      and env in (caller_app_environment_id,target_app_environment_id)
      and (gateway is null or gateway_environment_id=gateway) order by gateway_environment_id,id loop
    perform amux.app_api_queue_scoped_gateway(edge.gateway_environment_id,edge.team_id,edge.target_app_id);
  end loop;
  return coalesce(new,old);
end $$;
-- AFTER INSERT is essential: ON CONFLICT retries must not enqueue.
create trigger scoped_intent_queue after insert or update of revoked_at on amux.app_api_environment_edges
  for each row execute function amux.app_api_queue_scoped_change();
create trigger scoped_serving_queue after update on amux.app_environments
  for each row when ((old.current_deployment_id,old.frozen,old.lifecycle,old.protected,old.binding_revision)
    is distinct from (new.current_deployment_id,new.frozen,new.lifecycle,new.protected,new.binding_revision))
  execute function amux.app_api_queue_scoped_change();
create trigger scoped_identity_queue after insert or update or delete on amux.app_api_environment_identities
  for each row execute function amux.app_api_queue_scoped_change();
create trigger scoped_secret_queue after update on amux.app_secrets
  for each row when ((old.revoked_at,old.credential_revision,old.ciphertext)
    is distinct from (new.revoked_at,new.credential_revision,new.ciphertext))
  execute function amux.app_api_queue_scoped_change();
create trigger scoped_retirement_queue after insert on amux.app_api_identity_retirements
  for each row execute function amux.app_api_queue_scoped_change();

-- Legacy staging accepts a challenge echo. For a scoped edge only the verified
-- service entry points below may supply the corresponding receipt first.
create function amux.app_api_guard_scoped_ack() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_api_environment_edges where id=new.edge_id and scoped_projection)
      and not exists(select from amux.app_api_scoped_observations
        where request_id=new.request_id and side=new.action) then
    raise exception 'missing_scoped_observation' using errcode='PT409';
  end if;
  return new;
end $$;
create trigger scoped_observation_required before insert on amux.app_api_environment_edge_audit
  for each row when (new.action in ('caller','provider','gateway')) execute function amux.app_api_guard_scoped_ack();

-- Take all B1 locks in their global order before the first edge_context
-- takes a gateway share lock. Lease acquisition is a separate transaction.
create function amux.app_api_scoped_challenges(p_gateway uuid,p_generation bigint)
returns setof jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare apps uuid[]; envs uuid[]; e amux.app_api_environment_edges; facts jsonb; challenge jsonb;
  caller jsonb; provider jsonb; origin jsonb; pem jsonb; sealed jsonb; req uuid;
begin
  select array_agg(app_id order by id),array_agg(id order by id) into apps,envs
    from amux.app_environments where id in (
      select unnest(array[caller_app_environment_id,target_app_environment_id])
      from amux.app_api_environment_edges where gateway_environment_id=p_gateway
        and scoped_projection and revoked_at is null);
  if apps is not null then perform amux.lock_environment_snapshots(apps,envs); end if;
  for e in select * from amux.app_api_environment_edges where gateway_environment_id=p_gateway
      and scoped_projection and revoked_at is null and caller_app_environment_id=any(envs)
      and target_app_environment_id=any(envs) order by id for update loop
    begin
      perform amux.app_api_scoped_placement(e.actor_id,e.caller_app_id,e.caller_app_environment_id,
        e.target_app_id,e.target_app_environment_id,e.operation_id,e.method,e.path);
      facts:=amux.app_api_environment_edge_context(e,e.actor_id);
      if nullif(btrim(coalesce(facts#>>'{callerArtifact,1}',facts#>>'{callerArtifact,3}')),'') is null
          or nullif(btrim(coalesce(facts#>>'{targetArtifact,1}',facts#>>'{targetArtifact,3}')),'') is null then continue; end if;
      caller:=amux.app_api_scoped_binding(p_gateway,e.caller_app_id,e.caller_app_environment_id,'caller');
      provider:=amux.app_api_scoped_binding(p_gateway,e.target_app_id,e.target_app_environment_id,'provider');
      origin:=amux.app_api_scoped_origin(p_gateway,e.target_app_id,e.target_app_environment_id);
      pem:=amux.app_api_scoped_public_key(p_gateway,e.target_app_id,e.target_app_environment_id);
      if caller is null or provider is null or origin is null or pem is null then continue; end if;
      select jsonb_build_object('id',id,'app_id',app_id,'app_environment_id',app_environment_id,
        'kind',kind,'credential_revision',credential_revision,'encryption_version',encryption_version,
        'revoked_at',revoked_at,'ciphertext',ciphertext) into sealed
        from amux.app_secrets where id=(caller->>'secretId')::uuid and revoked_at is null;
      if sealed is null then continue; end if;
      select request_id into req from amux.app_api_environment_edge_attempts
        where request_id=e.current_request and edge_id=e.id and context=facts and actor_id=e.actor_id;
      challenge:=amux.app_api_begin_environment_edge(e.actor_id,e.id,coalesce(req,gen_random_uuid()));
      -- Only the trusted service receives sealed material. Never persist it in
      -- the attempt, observation or audit tables.
      return next challenge||origin||jsonb_build_object('caller',caller,'target',provider,
        'callerSecret',sealed,'targetPublicKey',pem,'deploymentsReady',
        (select count(*)=2 from amux.app_api_scoped_observations
          where request_id=(challenge->>'requestId')::uuid and side in ('caller','provider')));
    exception when sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' then
      -- Invalidated intents are withdrawals. Do not retain their old ACLs.
      continue;
    end;
  end loop;
  perform from amux.app_api_environments where id=p_gateway and generation=p_generation;
  if not found then raise exception 'stale_gateway_generation' using errcode='PT409'; end if;
end $$;

-- Return a single value so PostgREST row limits cannot silently truncate ACLs.
create function amux.app_api_scoped_manifest(p_gateway uuid,p_generation bigint)
returns jsonb language sql security definer set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(c order by c->>'edgeId'),'[]'::jsonb)
    from amux.app_api_scoped_challenges(p_gateway,p_generation) c
$$;

-- The trusted observer checks runtime material and readiness independently.
-- Persist only the reference to the immutable, non-secret facts it matched.
create function amux.app_api_observe_scoped_deployment(p_request uuid,p_side text,p_evidence jsonb)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare a amux.app_api_environment_edge_attempts; e amux.app_api_environment_edges;
  prefix text; proof jsonb;
begin
  if p_side is null or p_side not in ('caller','provider') then return false; end if;
  prefix:=case p_side when 'caller' then 'caller' else 'target' end;
  select * into a from amux.app_api_environment_edge_attempts where request_id=p_request;
  if not found or nullif(btrim(coalesce(a.context#>>array[prefix||'Artifact','1'],a.context#>>array[prefix||'Artifact','3'])),'') is null
      or p_evidence is distinct from jsonb_build_object(
    'deploymentId',a.context->(prefix||'DeploymentId'),'artifact',a.context->(prefix||'Artifact'),
    'identity',a.context->(p_side||'Identity'),'epoch',a.context->(prefix||'Epoch')) then return false; end if;
  e:=amux.app_api_lock_environment_edge(a.edge_id);
  if not e.scoped_projection or e.current_request is distinct from p_request or
      amux.app_api_environment_edge_context(e,a.actor_id) is distinct from a.context then return false; end if;
  if exists(select from amux.app_api_scoped_observations where request_id=p_request and side=p_side)
    then return true; end if;
  -- Once a hash is prepared the candidate set is sealed, even on a failed
  -- lease. Schedule fresh challenges instead of mutating the old snapshot.
  if exists(select from amux.app_api_jobs where environment_id=e.gateway_environment_id
      and generation=(a.context->>'gatewayGeneration')::bigint and publisher_snapshot_hash is not null) then
    perform amux.app_api_queue_scoped_gateway(e.gateway_environment_id,e.team_id,e.target_app_id);
    return false;
  end if;
  insert into amux.app_api_scoped_observations(request_id,side) values(p_request,p_side);
  proof:=a.context||jsonb_build_object('requestId',p_request,'projectionGeneration',a.projection_generation::text);
  if not amux.app_api_confirm_environment_edge(p_request,p_side,proof) then
    raise exception 'stale_deployment' using errcode='PT409';
  end if;
  return true;
exception when sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' then return false;
end $$;

-- Fence observations by the current lease's prepare time, not job creation:
-- retries keep the job ID and request IDs but must observe the proxy again.
alter table amux.app_api_jobs add column scoped_prepared_at timestamptz;
create function amux.app_api_stamp_scoped_preparation() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  new.scoped_prepared_at:=date_trunc('milliseconds',clock_timestamp());
  return new;
end $$;
create trigger scoped_preparation before update of publisher_prepared_lease on amux.app_api_jobs
  for each row when (new.publisher_prepared_lease is not null and
    new.publisher_prepared_lease is distinct from old.publisher_prepared_lease)
  execute function amux.app_api_stamp_scoped_preparation();

create function amux.app_api_finish_scoped_projection(p_gateway uuid,p_generation bigint,p_job uuid,
  p_lease uuid,p_hash text,p_routes jsonb,p_confirmations jsonb)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare manifest jsonb; candidate jsonb; receipt jsonb; observed timestamptz; proof jsonb;
  j amux.app_api_jobs; req uuid; expected integer:=0;
begin
  if jsonb_typeof(p_confirmations) is distinct from 'array' or p_hash is null or p_hash !~ '^[a-f0-9]{64}$'
    then return false; end if;
  manifest:=amux.app_api_scoped_manifest(p_gateway,p_generation);
  perform from amux.app_api_environments where id=p_gateway and generation=p_generation
    and direct_write_hash is null for update;
  if not found then return false; end if;
  select * into j from amux.app_api_jobs where id=p_job and environment_id=p_gateway
    and generation=p_generation and publisher_snapshot_hash=p_hash and scoped_prepared_at is not null;
  if not found then return false; end if;
  for candidate in select c from jsonb_array_elements(manifest) c where c @> '{"deploymentsReady":true}' loop
    expected:=expected+1;
    req:=(candidate->>'requestId')::uuid;
    select r into receipt from jsonb_array_elements(p_confirmations) r where r->>'requestId'=req::text;
    if not found or (receipt @> '{"probe":true}') is not true
        or jsonb_typeof(receipt->'observedAt') is distinct from 'string' then
      raise exception 'missing_scoped_confirmation' using errcode='PT409';
    end if;
    observed:=(receipt->>'observedAt')::timestamptz;
    if j.state='succeeded' then
      if not exists(select from amux.app_api_scoped_observations where request_id=req and side='gateway'
        and snapshot_hash=p_hash and observed_at=observed) then
        raise exception 'invalid_scoped_replay' using errcode='PT409';
      end if;
    else
      if observed<j.scoped_prepared_at or observed>clock_timestamp() or observed<=clock_timestamp()-interval '60 seconds'
        then raise exception 'stale_scoped_confirmation' using errcode='PT409'; end if;
      insert into amux.app_api_scoped_observations values(req,'gateway',observed,p_hash,
        jsonb_build_object('gatewayHost',candidate->'gatewayHost','attemptId',candidate->'attemptId',
          'upstreamOrigin',candidate->'upstreamOrigin'));
    end if;
    select context||jsonb_build_object('requestId',req,'projectionGeneration',projection_generation::text)
      into proof from amux.app_api_environment_edge_attempts where request_id=req;
    if not amux.app_api_confirm_environment_edge(req,'gateway',proof) then
      raise exception 'stale_scoped_edge' using errcode='PT409';
    end if;
  end loop;
  -- Raise within this subtransaction so even a last-moment lease loss rolls
  -- back every edge receipt, the v1 publication and the serving pointer.
  if expected<>jsonb_array_length(p_confirmations) or
    not amux.app_api_stage_one_publisher_direct_finish(p_gateway,p_job,p_generation,p_lease,true,p_hash,null,p_routes)
    then raise exception 'stale_scoped_publication' using errcode='PT409'; end if;
  return true;
exception when sqlstate 'PT409' or invalid_datetime_format or datetime_field_overflow then return false;
end $$;

revoke all on function amux.app_api_queue_scoped_gateway(uuid,uuid,uuid),
  amux.app_api_classify_scoped_edge(),amux.app_api_queue_scoped_change(),
  amux.app_api_guard_scoped_ack(),amux.app_api_stamp_scoped_preparation(),
  amux.app_api_scoped_challenges(uuid,bigint),amux.app_api_scoped_manifest(uuid,bigint),
  amux.app_api_observe_scoped_deployment(uuid,text,jsonb),
  amux.app_api_finish_scoped_projection(uuid,bigint,uuid,uuid,text,jsonb,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function amux.app_api_scoped_challenges(uuid,bigint),amux.app_api_scoped_manifest(uuid,bigint),
  amux.app_api_observe_scoped_deployment(uuid,text,jsonb),
  amux.app_api_finish_scoped_projection(uuid,bigint,uuid,uuid,text,jsonb,jsonb)
  to service_role;

-- No caller material or client-selected target. A prepared writer must match
-- the live lease. A restarting worker may use only the last applied release
-- and its exact observed origin, even when another gateway job is pending.
create function amux.app_api_scoped_origin_targets(p_gateway uuid,p_generation bigint,p_hash text,p_lease uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare apps uuid[]; envs uuid[]; e amux.app_api_environment_edges; a amux.app_api_environment_edge_attempts;
  origin jsonb; target jsonb; targets jsonb:='[]'; g bigint; digest text;
  background boolean:=p_generation is null and p_hash is null and p_lease is null;
begin
  select array_agg(app_id order by id),array_agg(id order by id) into apps,envs
    from amux.app_environments where id in (
      select unnest(array[caller_app_environment_id,target_app_environment_id])
      from amux.app_api_environment_edges where gateway_environment_id=p_gateway
        and scoped_projection and revoked_at is null);
  if apps is null then return targets; end if;
  perform amux.lock_environment_snapshots(apps,envs);
  for e in select * from amux.app_api_environment_edges where gateway_environment_id=p_gateway
      and scoped_projection and revoked_at is null and caller_app_environment_id=any(envs)
      and target_app_environment_id=any(envs) order by id for update loop
    begin
      select * into a from amux.app_api_environment_edge_attempts where edge_id=e.id and actor_id=e.actor_id
        and request_id=case when background then e.confirmed_request else e.current_request end;
      if not found or (select count(*) from amux.app_api_scoped_observations where request_id=a.request_id
          and side in ('caller','provider'))<>2 then continue; end if;
      perform amux.app_api_scoped_placement(e.actor_id,e.caller_app_id,e.caller_app_environment_id,
        e.target_app_id,e.target_app_environment_id,e.operation_id,e.method,e.path);
      if background then
        if not amux.app_api_environment_edge_ready(e.id) then continue; end if;
      elsif amux.app_api_environment_edge_context(e,e.actor_id) is distinct from a.context then continue;
      end if;
      origin:=amux.app_api_scoped_origin(p_gateway,e.target_app_id,e.target_app_environment_id);
      if origin is null or origin->>'attemptId' is distinct from a.context->>'targetDeploymentId' then continue; end if;
      g:=(a.context->>'gatewayGeneration')::bigint;
      if background then
        select r.snapshot_hash into digest from amux.app_api_environments b
          join amux.app_api_gateway_releases r on r.environment_id=b.id and r.generation=b.applied_generation
          join amux.app_api_jobs j on j.id=r.job_id and j.environment_id=b.id and j.generation=r.generation
          join amux.app_api_scoped_observations o on o.request_id=a.request_id and o.side='gateway'
            and o.snapshot_hash=r.snapshot_hash and o.serving_origin=origin
          where b.id=p_gateway and b.direct_write_hash is null and r.generation=g
            and r.publisher_instance='cloud-api-direct-v1' and r.direct_routes_hash is not null
            and j.scoped_required and j.state='succeeded' and j.publisher_snapshot_hash=r.snapshot_hash
            and j.publisher_ack_lease_fingerprint is not null;
        if not found then continue; end if;
      else
        if g is distinct from p_generation or not exists(select from amux.app_api_jobs j
          join amux.app_api_environments b on b.id=j.environment_id and b.direct_write_hash is null
          where j.environment_id=p_gateway and j.generation=g and j.scoped_required
            and j.publisher_snapshot_hash=p_hash and j.publisher_prepared_lease=p_lease
            and amux.app_api_stage_one_publisher_is_current(p_gateway,j.id,g,p_lease)) then continue; end if;
        digest:=p_hash;
      end if;
      select origin||jsonb_build_object('gatewayEnvironmentId',p_gateway,'gatewayGeneration',g::text,
        'snapshotHash',digest,'requestId',a.request_id,'targetAppId',r.id,'targetAppEnvironmentId',n.id,
        'initial',n.id=m.initial_environment_id,'environmentCode',n.code,'appCode',r.app_code,
        'slug',r.slug,'functionNamingMode',r.function_naming_mode,'fcFunctionName',r.fc_function_name,
        'profile',r.infra_profile) into target from amux.runtime_app(e.target_app_id,e.target_app_environment_id) r
        join amux.app_environment_migrations m on m.app_id=r.id and m.phase='active'
        join amux.app_environments n on n.app_id=r.id and n.id=e.target_app_environment_id
        where r.id=e.target_app_id and r.fc_region='cn-hangzhou' and r.fc_status='live'
          and n.current_deployment_id=(origin->>'attemptId')::uuid;
      if found then targets:=targets||jsonb_build_array(target); end if;
    exception when sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' then continue;
    end;
  end loop;
  -- Kong caches one token per attempt. A stale ACL on any route sharing
  -- that token blocks the attempt until the next complete release.
  if background then
    select coalesce(jsonb_agg(t order by t->>'requestId'),'[]'::jsonb) into targets
      from jsonb_array_elements(targets) t where not exists(
        select from amux.app_api_scoped_observations o where o.side='gateway'
          and o.snapshot_hash=t->>'snapshotHash' and o.serving_origin->>'attemptId'=t->>'attemptId'
          and not targets @> jsonb_build_array(jsonb_build_object('requestId',o.request_id)));
  end if;
  return targets;
end $$;
revoke all on function amux.app_api_scoped_origin_targets(uuid,bigint,text,uuid) from public,anon,authenticated,service_role;
grant execute on function amux.app_api_scoped_origin_targets(uuid,bigint,text,uuid) to service_role;
