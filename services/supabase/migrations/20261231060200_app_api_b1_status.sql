-- Preflight the complete runtime tranche before installing any new RPC.
-- The original owner retains the lifecycle entrypoints. Never self-grant.
do $runtime_precheck$
begin
 if exists(select from unnest(array[
    'amux.assert_environment_fence(uuid,uuid,uuid,bigint)',
    'amux.operation_fence(amux.app_environment_operations)',
    'amux.app_api_lock_environment_edge(uuid)','amux.app_api_environment_admin(uuid,jsonb)',
    'amux.app_api_actor(uuid,uuid,text)','amux.app_api_environment_edge_ready(uuid)',
    'amux.app_api_scoped_origin(uuid,uuid,uuid)','amux.app_api_scoped_public_key(uuid,uuid,uuid)',
    'amux.runtime_app(uuid,uuid)','amux.app_api_scoped_binding(uuid,uuid,uuid,text)',
    'amux.read_environment_snapshot(uuid,uuid,uuid)']) sig
    where not has_function_privilege(current_user,sig,'execute'))
 or exists(select from unnest(array['amux.members','amux.actors','amux.app_secrets','amux.app_releases',
    'amux.app_release_archive_recoveries','amux.app_environment_bindings','amux.app_environment_migrations',
    'amux.app_api_scoped_origins','amux.app_api_environments','amux.app_api_gateway_releases',
    'amux.app_api_jobs','amux.app_api_scoped_observations','amux.app_api_environment_edge_attempts']) t
    where not has_table_privilege(current_user,t,'select'))
 or exists(select from unnest(array['amux.members','amux.actors','amux.app_api_environments']) t
    where not has_any_column_privilege(current_user,t,'update'))
 or not has_table_privilege(current_user,'amux.app_api_scoped_origins','insert')
 or not has_table_privilege(current_user,'amux.app_api_scoped_origins','update')
 or not has_table_privilege(current_user,'amux.app_environment_deployments','references')
 then raise exception 'b1_runtime_precheck' using errcode='42501'; end if;
end $runtime_precheck$;

-- Only store evidence from the independent authenticated proxy observer. A
-- successful Admin API write cannot attest to data-plane cache convergence.
create table amux.app_api_b1_denials (
 edge_id uuid primary key references amux.app_api_environment_edges(id),
 challenge jsonb not null, members jsonb not null, observations jsonb not null,
 verified_at timestamptz not null default clock_timestamp()
);
alter table amux.app_api_b1_denials enable row level security;
revoke all on amux.app_api_b1_denials from public,anon,authenticated,service_role;

-- Only a previously published route supplies a verifiable host and credential.
-- Never substitute a newly issued credential or probe a re-authorized pair.
create function amux.app_api_b1_denial_challenges(p_gateway uuid,p_edge uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(c.proof order by e.id),'[]'::jsonb)
 from amux.app_api_environment_edges e
 join amux.app_api_environments g on g.id=e.gateway_environment_id and g.generation=g.applied_generation
   and g.direct_write_hash is null
 join amux.app_api_jobs j on j.environment_id=g.id and j.generation=g.generation and j.scoped_required
   and j.state='succeeded' and j.stage_one_publisher_owned and j.publisher_ack_lease_fingerprint is not null
 join amux.app_api_gateway_releases r on r.environment_id=g.id and r.generation=g.generation and r.job_id=j.id
   and r.publisher_instance='cloud-api-direct-v1' and r.snapshot_hash=j.publisher_snapshot_hash
   and r.direct_routes_hash is not null and r.acknowledged_at>=e.revoked_at
 join lateral (
   select a.request_id,a.context,o.serving_origin from amux.app_api_environment_edge_attempts a
    join amux.app_api_scoped_observations o on o.request_id=a.request_id and o.side='gateway'
    where a.edge_id=e.id order by a.projection_generation desc limit 1
 ) prior on (prior.context->>'gatewayGeneration')::bigint<g.generation
 cross join lateral (select jsonb_build_object('edgeId',e.id,'gatewayEnvironmentId',g.id,
   'gatewayGeneration',g.generation::text,'jobId',j.id,'snapshotHash',r.snapshot_hash,
   'requestId',prior.request_id,'gatewayHost',prior.serving_origin->>'gatewayHost',
   'callerReservationId',prior.context#>>'{callerIdentity,0}',
   'callerAppId',e.caller_app_id,'callerAppEnvironmentId',e.caller_app_environment_id,
   'targetAppId',e.target_app_id,'targetAppEnvironmentId',e.target_app_environment_id,
   'method',e.method,'path',e.path) as proof) c
 where e.gateway_environment_id=p_gateway and e.scoped_projection and e.revoked_at is not null
   and (p_edge is null or e.id=p_edge)
   and not exists(select from amux.app_api_environment_edges n where n.revoked_at is null
     and (n.gateway_environment_id,n.caller_app_environment_id,n.target_app_environment_id,n.method,n.path)
       =(g.id,e.caller_app_environment_id,e.target_app_environment_id,e.method,e.path))
   and (p_edge is not null or not exists(select from amux.app_api_b1_denials d
     where d.edge_id=e.id and d.challenge=c.proof))
$$;

create function amux.app_api_b1_confirm_denial(p_challenge jsonb,p_members jsonb,p_observations jsonb)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare
 g uuid:=(p_challenge->>'gatewayEnvironmentId')::uuid; edge uuid:=(p_challenge->>'edgeId')::uuid;
 ids jsonb:=p_members->'proxyIds'; size integer;
begin
 perform from amux.app_api_environments where id=g for share;
 if not found or amux.app_api_b1_denial_challenges(g,edge) is distinct from jsonb_build_array(p_challenge)
   or jsonb_typeof(p_observations) is distinct from 'array' or jsonb_typeof(ids) is distinct from 'array'
   or jsonb_typeof(p_members->'revision') is distinct from 'string' or btrim(p_members->>'revision')=''
   or p_members<>jsonb_build_object('revision',p_members->'revision','proxyIds',ids)
 then return false; end if;
 size:=jsonb_array_length(ids);
 if size=0 or size<>jsonb_array_length(p_observations)
   or size<>(select count(distinct val) from jsonb_array_elements(ids) val
      where jsonb_typeof(val)='string' and val#>>'{}' ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$')
   or size<>(select count(distinct o->>'proxyId') from jsonb_array_elements(p_observations) o
     where ids ? (o->>'proxyId') and o->'status' in ('401'::jsonb,'403'::jsonb,'404'::jsonb)
       and o=jsonb_build_object('proxyId',o->>'proxyId','challenge',p_challenge,'status',o->'status',
         'upstreamHits',0,'nonce',o->>'nonce'))
   or size<>(select count(distinct (o->>'nonce')::uuid) from jsonb_array_elements(p_observations) o)
 then return false; end if;
 insert into amux.app_api_b1_denials(edge_id,challenge,members,observations)
 values(edge,p_challenge,p_members,p_observations)
 on conflict(edge_id) do update set challenge=excluded.challenge,members=excluded.members,
   observations=excluded.observations,verified_at=clock_timestamp()
 where app_api_b1_denials.challenge<>excluded.challenge;
 return true;
exception when invalid_text_representation then return false;
end $$;
revoke all on function amux.app_api_b1_denial_challenges(uuid,uuid),amux.app_api_b1_confirm_denial(jsonb,jsonb,jsonb)
 from public,anon,authenticated,service_role;
grant execute on function amux.app_api_b1_denial_challenges(uuid,uuid),amux.app_api_b1_confirm_denial(jsonb,jsonb,jsonb)
 to service_role;

-- Authorize even a retry against the immutable provider pair, never a default.
create function amux.app_api_b1_grant_status(actor_id uuid,target_app_id uuid,target_app_environment_id uuid,edge_id uuid)
returns text language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_api_environment_edges; t jsonb;
begin
  e:=amux.app_api_lock_environment_edge(edge_id);
  if not e.scoped_projection or (e.target_app_id,e.target_app_environment_id)
      is distinct from (target_app_id,target_app_environment_id) then
    raise exception 'invalid_environment_pair' using errcode='PT404';
  end if;
  t:=amux.read_environment_snapshot(actor_id,target_app_id,target_app_environment_id);
  if amux.app_api_environment_admin(actor_id,t) is not true or (t->>'teamId')::uuid is distinct from e.team_id then
    raise exception 'app_api_forbidden' using errcode='PT403';
  end if;
  -- A controller ACK cannot prove a denial by the actual data plane.
  if e.revoked_at is not null then
    if exists(select from amux.app_api_b1_denials d where d.edge_id=e.id
      and amux.app_api_b1_denial_challenges(e.gateway_environment_id,e.id)=jsonb_build_array(d.challenge))
    then return 'denial_verified'; end if;
    return 'revoking';
  end if;
  if amux.app_api_environment_edge_ready(e.id) and exists(
    select from amux.app_api_scoped_observations o
      join amux.app_api_environments g on g.id=e.gateway_environment_id
      join amux.app_api_gateway_releases r on r.environment_id=g.id and r.generation=g.applied_generation
      join amux.app_api_environment_edge_attempts a on a.request_id=o.request_id
    where o.request_id=e.confirmed_request and o.side='gateway' and r.snapshot_hash=o.snapshot_hash
      and r.generation=(a.context->>'gatewayGeneration')::bigint and g.direct_write_hash is null
      and r.publisher_instance='cloud-api-direct-v1' and r.direct_routes_hash is not null
      and o.serving_origin=amux.app_api_scoped_origin(g.id,e.target_app_id,e.target_app_environment_id))
  then return 'publication_confirmed'; end if;
  if (select count(*) from amux.app_api_deploy_scopes s
      join amux.app_environments n on n.id=s.environment_id and n.current_deployment_id=s.attempt_id
      where s.edge_id=e.id and s.environment_id in (e.caller_app_environment_id,e.target_app_environment_id))=2
  then return 'accepted'; end if;
  return 'pending_deployment';
end $$;

-- The work queue is mutable. Always recover the whole frozen gateway set
-- from withdrawal records, including gateways which already replied.
create function amux.app_api_b1_withdrawal_scope(op uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('teamId',a.team_id,'appId',o.app_id,'appEnvironmentId',o.environment_id,
   'operationId',o.id,'generation',o.generation::text,'bindingRevision',o.binding_revision::text,
   'attemptId',null,'gateways',jsonb_agg(distinct w.gateway_environment_id order by w.gateway_environment_id))
 from amux.app_environment_operations o join amux.apps a on a.id=o.app_id
 join amux.app_api_scoped_withdrawals w on w.operation_id=o.id
 where o.id=op and o.kind='undeploy' and o.attempt_id is null and o.finished_at is null
 group by o.id,a.team_id
$$;
revoke all on function amux.app_api_b1_grant_status(uuid,uuid,uuid,uuid),amux.app_api_b1_withdrawal_scope(uuid)
 from public,anon,authenticated;
grant execute on function amux.app_api_b1_grant_status(uuid,uuid,uuid,uuid),amux.app_api_b1_withdrawal_scope(uuid)
 to service_role;
