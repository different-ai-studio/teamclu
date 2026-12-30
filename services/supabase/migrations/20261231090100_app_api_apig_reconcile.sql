-- The service deployment observer pins a verified caller delivery to the
-- exact credential and both serving attempts. No credential data in jobs.
-- A successful deployment alone is insufficient evidence of key delivery.
create function amux.app_api_apig_context(e amux.app_api_environment_edges)
returns jsonb language plpgsql set search_path=pg_catalog as $$
declare s jsonb; b jsonb; placements jsonb;
begin
  if e.revoked_at is not null or e.scoped_projection then return null; end if;
  -- Candidate policy may lag current placement. Validate the live unique
  -- intersection too, without bootstrapping new policy in an ACK.
  placements:=amux.app_api_scoped_placement(e.actor_id,e.caller_app_id,e.caller_app_environment_id,
    e.target_app_id,e.target_app_environment_id,e.operation_id,e.method,e.path);
  if (placements#>'{caller,gatewayEnvironmentIds}' ? e.gateway_environment_id::text
      and placements#>'{target,gatewayEnvironmentIds}' ? e.gateway_environment_id::text) is not true
    then return null; end if;
  s:=amux.app_api_resolve_environment_edge(e.actor_id,e.caller_app_id,e.caller_app_environment_id,
    e.target_app_id,e.target_app_environment_id,e.operation_id,e.method,e.path);
  if (s->>'gatewayEnvironmentId',s->>'teamId',s->>'routeId',s->>'bindingVersion') is distinct from
     (e.gateway_environment_id::text,e.team_id::text,e.initial_scope->>'routeId',e.initial_scope->>'bindingVersion')
    or s->>'callerDeploymentId' is null or s->>'targetDeploymentId' is null then return null; end if;
  b:=amux.app_api_scoped_binding(e.gateway_environment_id,e.caller_app_id,e.caller_app_environment_id,'caller');
  if not exists(select from amux.app_api_apig_rules where edge_id=e.id
      and reservation_id=(b->>'reservationId')::uuid) then return null; end if;
  -- APIG uses current placement and the caller binding, never a Kong provider enrollment.
  return s||jsonb_build_object('apigReady',true,'callerIdentity',b,
    'callerEpoch',(select api_serving_epoch from amux.app_environments where id=e.caller_app_environment_id),
    'targetEpoch',(select api_serving_epoch from amux.app_environments where id=e.target_app_environment_id));
exception when sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' then return null;
end $$;

-- Only a trusted observer after caller approval and deployment verification.
-- Pass epochs from that observation, never freshly read values on retry:
-- A -> NULL -> A leaves attempt and binding revision unchanged.
-- Do not expose this RPC or accept client-provided proof via the grants API.
create function amux.app_api_apig_deployed(p_edge uuid,p_revision bigint,p_binding jsonb,
  p_caller_attempt uuid,p_target_attempt uuid,p_caller_revision bigint,p_target_revision bigint,
  p_caller_epoch bigint,p_target_epoch bigint)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_api_environment_edges; s jsonb;
begin
  e:=amux.app_api_lock_environment_edge(p_edge);
  s:=amux.app_api_apig_context(e);
  if s is null or (s->'callerIdentity',s->>'callerDeploymentId',s->>'targetDeploymentId',
       s->>'callerBindingRevision',s->>'targetBindingRevision',s->>'callerEpoch',s->>'targetEpoch') is distinct from
     (p_binding,p_caller_attempt::text,p_target_attempt::text,p_caller_revision::text,p_target_revision::text,
      p_caller_epoch::text,p_target_epoch::text)
    then return false; end if;
  update amux.app_api_apig_jobs set context=s,interrupted=interrupted or state='running',state='queued',lease_until=null,lease_token=null,lease_owner=null
    where edge_id=p_edge and generation=p_revision and not withdrawal
      and (state='queued' or (state='running' and lease_until<=clock_timestamp()));
  return found;
end $$;

-- Lock apps/environments before edges and jobs, just like grant and revoke.
-- Never lease a grant while either deployment or its delivery proof is absent.
create function amux.app_api_apig_claim(p_gateway uuid,p_owner text,p_seconds integer)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_api_environment_edges; j amux.app_api_apig_jobs; candidate record; result jsonb;
begin
  if (p_owner ~ '^[A-Za-z0-9._-]{1,128}$' and p_seconds between 1 and 300) is not true
    then raise exception 'invalid_lease' using errcode='PT422'; end if;
  for candidate in select id,edge_id from amux.app_api_apig_jobs
      where environment_id=p_gateway and (withdrawal or context is not null)
        and (state='queued' or (state='running' and lease_until<=clock_timestamp()))
      order by withdrawal desc,created_at,id loop
    -- A stale grant must not starve other ready work or hold locks while
    -- scanning the rest of the gateway. Roll back the subtransaction's locks.
    begin
      e:=amux.app_api_lock_environment_edge(candidate.edge_id);
      select * into j from amux.app_api_apig_jobs where id=candidate.id
        and (state='queued' or (state='running' and lease_until<=clock_timestamp())) for update;
      if not found or j.withdrawal<>(e.revoked_at is not null)
        or (not j.withdrawal and j.context is distinct from amux.app_api_apig_context(e))
        then raise no_data_found; end if;
      update amux.app_api_apig_jobs set interrupted=interrupted or state='running',state='running',lease_owner=p_owner,lease_token=gen_random_uuid(),
        lease_until=clock_timestamp()+make_interval(secs=>p_seconds)
        where id=j.id returning * into j;
      select jsonb_build_object('jobId',j.id,'reservationId',r.reservation_id,'edgeId',j.edge_id,'revision',j.generation::text,
        'lease',j.lease_token,'withdrawal',j.withdrawal,'gatewayEnvironmentId',p_gateway,'instanceId',g.instance_id,
        'namespace',jsonb_build_object('accountId',g.account_id,'region',g.region,
          'environmentId',g.apig_environment_id,'httpApiId',g.http_api_id),
        'teamId',e.team_id,'callerAppId',e.caller_app_id,'callerAppEnvironmentId',r.caller_environment_id,
        'targetAppId',e.target_app_id,'targetAppEnvironmentId',r.target_environment_id,'operationId',e.operation_id,
        'method',r.method,'path',r.path,'routeKey',t.route_key,'context',j.context,
        'consumerId',case when j.withdrawal then r.withdrawal_consumer_id else c.consumer_id end,
        'serviceId',t.bound_service_id,'previousQualifier',t.bound_qualifier,
        'previousPendingQualifiers',t.pending_qualifiers,'routeId',t.route_id,'ruleId',r.rule_id)
        into strict result
        from amux.app_api_apig_rules r join amux.app_api_apig_gateways g using(gateway_environment_id)
        join amux.app_api_apig_consumers c using(gateway_environment_id,caller_environment_id)
        join amux.app_api_apig_services s using(gateway_environment_id,target_environment_id)
        join amux.app_api_apig_routes t using(gateway_environment_id,target_environment_id,method,path)
        where r.edge_id=j.edge_id and r.revision=j.generation for update of t;
      -- A later lease can expire before writing. Keep every distinct
      -- candidate since the last ACK, returning the pre-lease snapshot.
      if not j.withdrawal and j.context->>'apigQualifier' is not null
        and j.context->>'apigQualifier' is distinct from result->>'previousQualifier'
        and not ((result->'previousPendingQualifiers') ? (j.context->>'apigQualifier')) then
        update amux.app_api_apig_routes set pending_qualifiers=array_append(pending_qualifiers,j.context->>'apigQualifier')
          where gateway_environment_id=p_gateway and target_environment_id=e.target_app_environment_id
            and method=e.method and path=e.path;
        if not found then raise no_data_found; end if;
      end if;
      return result;
    exception when no_data_found then null;
    end;
  end loop;
  return null;
end $$;

create function amux.app_api_apig_current(p_job uuid,p_revision bigint,p_lease uuid,
  p_check_withdrawal boolean default false)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_api_environment_edges; j amux.app_api_apig_jobs; edge uuid;
begin
  select edge_id into edge from amux.app_api_apig_jobs where id=p_job;
  if not found then return false; end if;
  e:=amux.app_api_lock_environment_edge(edge);
  select * into j from amux.app_api_apig_jobs where id=p_job and state='running'
    and generation=p_revision and lease_token=p_lease for update;
  return (found and j.withdrawal=(e.revoked_at is not null)
    and exists(select from amux.app_api_apig_rules where edge_id=edge and revision=p_revision)
    and (j.withdrawal or (j.context is not null and j.context=amux.app_api_apig_context(e)))
    -- Require all old proofs only after removing APIG access.
    and (not p_check_withdrawal or (j.withdrawal and amux.app_api_apig_old_entries_clear(e.id)))
    and j.lease_until>clock_timestamp()) is true;
end $$;

-- Success requires a read-back digest. Withdrawal records absence, leaving
-- shared mappings and the previous rule ID intact for audit and cleanup.
create function amux.app_api_apig_finish(p_job uuid,p_revision bigint,p_lease uuid,p_hash text,
  p_consumer text,p_service text,p_route text,p_rule text)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare j amux.app_api_apig_jobs; r amux.app_api_apig_rules;
begin
  if amux.app_api_apig_current(p_job,p_revision,p_lease) is not true
    or (p_hash ~ '^[a-f0-9]{64}$') is not true then return false; end if;
  select * into strict j from amux.app_api_apig_jobs where id=p_job;
  select * into strict r from amux.app_api_apig_rules where edge_id=j.edge_id;
  if j.withdrawal then
    if num_nonnulls(p_consumer,p_service,p_route,p_rule)<>0
      or amux.app_api_apig_old_entries_clear(j.edge_id) is not true then return false; end if;
  else
    if num_nonnulls(p_consumer,p_service,p_route,p_rule)<>4 then return false; end if;
    update amux.app_api_apig_consumers set consumer_id=p_consumer
      where gateway_environment_id=j.environment_id and caller_environment_id=r.caller_environment_id
        and (consumer_id is null or consumer_id=p_consumer);
    if not found then raise no_data_found; end if;
    update amux.app_api_apig_services set service_id=p_service
      where gateway_environment_id=j.environment_id and target_environment_id=r.target_environment_id;
    if not found then raise no_data_found; end if;
    update amux.app_api_apig_routes set route_id=p_route,bound_service_id=p_service,
        bound_qualifier=j.context->>'apigQualifier',pending_qualifiers='{}'
      where gateway_environment_id=j.environment_id and target_environment_id=r.target_environment_id
        and method=r.method and path=r.path and (route_id is null or route_id=p_route)
        and (bound_service_id is null or bound_service_id=p_service
             or bound_qualifier<>j.context->>'apigQualifier');
    if not found then raise no_data_found; end if;
    update amux.app_api_apig_rules set rule_id=p_rule where edge_id=j.edge_id and (rule_id is null or rule_id=p_rule);
    if not found then raise no_data_found; end if;
  end if;
  update amux.app_api_apig_jobs set state='succeeded',acknowledged_at=clock_timestamp(),
    publisher_snapshot_hash=p_hash,lease_until=null,lease_token=null,lease_owner=null
    where id=j.id and lease_until>clock_timestamp();
  if not found then raise no_data_found; end if;
  return true;
exception when no_data_found or unique_violation or check_violation then return false;
end $$;

revoke all on function amux.app_api_apig_context(amux.app_api_environment_edges),
  amux.app_api_apig_deployed(uuid,bigint,jsonb,uuid,uuid,bigint,bigint,bigint,bigint),
  amux.app_api_apig_claim(uuid,text,integer),amux.app_api_apig_current(uuid,bigint,uuid,boolean),
  amux.app_api_apig_finish(uuid,bigint,uuid,text,text,text,text,text)
  from public,anon,authenticated,service_role;
grant execute on function amux.app_api_apig_deployed(uuid,bigint,jsonb,uuid,uuid,bigint,bigint,bigint,bigint),
  amux.app_api_apig_claim(uuid,text,integer),amux.app_api_apig_current(uuid,bigint,uuid,boolean),
  amux.app_api_apig_finish(uuid,bigint,uuid,text,text,text,text,text) to service_role;
