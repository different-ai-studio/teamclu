-- Even an old observer with a correct numeric pin cannot attest a DNS provider.
create or replace function amux.app_api_apig_verified(p_gateway uuid,p_environment uuid,p_attempt uuid,
 p_qualifier text,p_epoch bigint,p_binding_revision bigint)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare app uuid; serving jsonb;
begin
 if (p_qualifier ~ '^[1-9][0-9]{0,19}$') is not true then return false; end if;
 select app_id into app from amux.app_environments where id=p_environment;
 if not found then return false; end if;
 perform amux.lock_environment_snapshots(array[app],array[p_environment]);
 if exists(select from amux.app_secrets where app_environment_id=p_environment and kind='app_api_origin_key')
   then return false; end if;
 serving:=amux.app_api_b1_serving(app,p_environment,p_gateway);
 if (serving#>>'{deployment,id}'=p_attempt::text and serving->>'apiServingEpoch'=p_epoch::text
   and serving#>>'{snapshot,bindingRevision}'=p_binding_revision::text
   and serving#>'{material,apigTargets}' ? p_gateway::text
   and exists(select from amux.app_api_apig_gateways where gateway_environment_id=p_gateway
     and account_id=serving->>'account')
   and not exists(select from amux.app_environment_operations where environment_id=p_environment
     and finished_at is null)) is not true then return false; end if;
 insert into amux.app_api_apig_versions as v values(p_gateway,p_environment,p_attempt,p_epoch,p_binding_revision,p_qualifier)
 on conflict(gateway_environment_id,attempt_id) do update set serving_epoch=excluded.serving_epoch,
   binding_revision=excluded.binding_revision where v.qualifier=excluded.qualifier and v.environment_id=excluded.environment_id;
 return found;
exception when sqlstate 'PT404' or sqlstate '55000' then return false;
end $$;

-- Pin the executor at rule creation. Registration never silently reclassifies
-- an FC3 rule, service or route. Historical withdrawals stay on their executor.
alter table amux.app_api_apig_rules add column origin_mode boolean not null default false;
alter table amux.app_api_apig_routes add column bound_origin jsonb,
 add column pending_origins jsonb not null default '[]';

create function amux.app_api_pin_origin_mode() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 new.origin_mode:=exists(select from amux.app_secrets
   where app_environment_id=new.target_environment_id and kind='app_api_origin_key');
 if new.origin_mode and (exists(select from amux.app_api_apig_rules where gateway_environment_id=new.gateway_environment_id
      and target_environment_id=new.target_environment_id and not origin_mode and edge_id<>new.edge_id)
    or exists(select from amux.app_api_apig_routes where gateway_environment_id=new.gateway_environment_id
      and target_environment_id=new.target_environment_id and (bound_qualifier is not null or cardinality(pending_qualifiers)>0
        or (bound_service_id is not null and bound_origin is null))))
 then raise exception 'apig_legacy_binding' using errcode='PT409'; end if;
 return new;
end $$;
revoke all on function amux.app_api_pin_origin_mode() from public,anon,authenticated,service_role;
create trigger apig_pin_origin_mode before insert on amux.app_api_apig_rules
 for each row execute function amux.app_api_pin_origin_mode();

alter function amux.app_api_apig_delivery(amux.app_api_environment_edges) rename to app_api_fc3_delivery;
create function amux.app_api_apig_delivery(e amux.app_api_environment_edges)
returns jsonb language plpgsql set search_path=pg_catalog as $$
declare b jsonb; c jsonb; origin jsonb; s jsonb; placement jsonb;
begin
 if e.revoked_at is not null or e.scoped_projection then return null; end if;
 if not exists(select from amux.app_api_apig_rules where edge_id=e.id and origin_mode) then
   if exists(select from amux.app_secrets where app_environment_id=e.target_app_environment_id and kind='app_api_origin_key')
     then return null; end if;
   return amux.app_api_fc3_delivery(e);
 end if;
 if exists(select from amux.app_environment_operations where environment_id=e.caller_app_environment_id and finished_at is null)
   then return null; end if;
 placement:=amux.app_api_scoped_placement(e.actor_id,e.caller_app_id,e.caller_app_environment_id,
   e.target_app_id,e.target_app_environment_id,e.operation_id,e.method,e.path);
 if (placement#>'{caller,gatewayEnvironmentIds}' ? e.gateway_environment_id::text
   and placement#>'{target,gatewayEnvironmentIds}' ? e.gateway_environment_id::text) is not true then return null; end if;
 s:=amux.app_api_resolve_environment_edge(e.actor_id,e.caller_app_id,e.caller_app_environment_id,
   e.target_app_id,e.target_app_environment_id,e.operation_id,e.method,e.path);
 if (s->>'gatewayEnvironmentId',s->>'teamId',s->>'routeId',s->>'bindingVersion') is distinct from
   (e.gateway_environment_id::text,e.team_id::text,e.initial_scope->>'routeId',e.initial_scope->>'bindingVersion')
 then return null; end if;
 b:=amux.app_api_scoped_binding(e.gateway_environment_id,e.caller_app_id,e.caller_app_environment_id,'caller');
 if not exists(select from amux.app_api_apig_rules where edge_id=e.id and reservation_id=(b->>'reservationId')::uuid)
   then return null; end if;
 c:=amux.app_api_b1_serving(e.caller_app_id,e.caller_app_environment_id,e.gateway_environment_id);
 if not exists(select from jsonb_array_elements(c#>'{material,callers}') item where item->>'mode'='apig'
   and item->'binding'=b and item->'targets' ? e.target_app_environment_id::text) then return null; end if;
 origin:=amux.app_api_origin_binding(e.target_app_id,e.target_app_environment_id,e.gateway_environment_id);
 if origin is null or not exists(select from amux.app_api_origin_checks where environment_id=e.target_app_environment_id
     and status='passed' and binding-'bindingRevision'=origin-'bindingRevision')
 then return null; end if;
 return s||jsonb_build_object('apigReady',true,'originBinding',origin,'callerIdentity',b,
   'callerEpoch',(c->>'apiServingEpoch')::bigint,'targetEpoch',(origin->>'servingEpoch')::bigint);
exception when sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' or sqlstate '55000' then return null;
end $$;
revoke all on function amux.app_api_apig_delivery(amux.app_api_environment_edges) from public,anon,authenticated,service_role;

-- The only policy input containing ciphertext is scoped to a live lease.
alter function amux.app_api_apig_material(uuid,bigint,uuid) rename to app_api_fc3_material;
revoke all on function amux.app_api_fc3_material(uuid,bigint,uuid) from public,anon,authenticated,service_role;
create function amux.app_api_apig_material(p_job uuid,p_revision bigint,p_lease uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare j amux.app_api_apig_jobs; b jsonb; k jsonb; caller jsonb;
begin
 select * into j from amux.app_api_apig_jobs where id=p_job and not withdrawal;
 if not found then return null; end if;
 if not exists(select from amux.app_api_apig_rules where edge_id=j.edge_id and origin_mode)
   then return amux.app_api_fc3_material(p_job,p_revision,p_lease); end if;
 if not amux.app_api_apig_current(p_job,p_revision,p_lease) then return null; end if;
 select * into strict j from amux.app_api_apig_jobs where id=p_job;
 b:=j.context->'originBinding';
 k:=j.context->'callerIdentity';
 select jsonb_build_object('id',id,'app_id',app_id,'app_environment_id',app_environment_id,
     'kind',kind,'credential_revision',credential_revision,'revoked_at',revoked_at,
     'encryption_version',encryption_version,'ciphertext',ciphertext) into caller
   from amux.app_secrets where id=(k->>'secretId')::uuid and app_id=(k->>'appId')::uuid
     and app_environment_id=(k->>'appEnvironmentId')::uuid and credential_revision=(k->>'revision')::integer
     and revoked_at is null and encryption_version=2;
 if caller is null then return null; end if;
 return jsonb_build_object('secret',caller,
   'originSecret',amux.app_api_origin_secret((b->>'appId')::uuid,(b->>'appEnvironmentId')::uuid,null,'read',null,null),
   'backend',jsonb_build_object('sourceType','DNS','endpoint',b->'endpoint','triggerId',b->'triggerId',
      'functionName',b->'functionName','appEnvironmentId',b->'appEnvironmentId','attemptId',b->'attemptId',
      'bindingRevision',b->'bindingRevision'));
end $$;
revoke all on function amux.app_api_apig_material(uuid,bigint,uuid) from public,anon,authenticated;
grant execute on function amux.app_api_apig_material(uuid,bigint,uuid) to service_role;

-- Preserve the original lock order, failed-lease recovery and interrupted
-- withdrawal repair. Choose the executor before claiming even a withdrawal
-- (which intentionally has no job context or current runtime credentials).
create function amux.app_api_claim_executor(p_gateway uuid,p_owner text,p_seconds integer,p_dns boolean)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_api_environment_edges; j amux.app_api_apig_jobs; candidate record; result jsonb;
begin
  if (p_owner ~ '^[A-Za-z0-9._-]{1,128}$' and p_seconds between 1 and 300) is not true
    then raise exception 'invalid_lease' using errcode='PT422'; end if;
  for candidate in select id,edge_id from amux.app_api_apig_jobs
      where exists(select from amux.app_api_apig_rules rule
        where rule.edge_id=app_api_apig_jobs.edge_id and rule.origin_mode=p_dns)
        and environment_id=p_gateway and (withdrawal or context is not null)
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
      -- The target lock above serializes claims. Each DNS service belongs
      -- to one gateway/target pair. Never let another consumer clear an
      -- in-flight route write. Withdrawal remains independent and first.
      if p_dns and not j.withdrawal and exists(
        select from amux.app_api_apig_jobs active join amux.app_api_apig_rules r using(edge_id)
        where active.environment_id=p_gateway and r.target_environment_id=e.target_app_environment_id
          and not active.withdrawal and (
            (active.state='running' and active.lease_until>clock_timestamp())
            -- Revocation clears lease_until. Its delayed readback preserves
            -- the original write horizon even after an early absence ACK.
            or (active.state='superseded' and active.recheck_after>clock_timestamp())))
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
        'serviceId',case when p_dns then s.service_id else t.bound_service_id end,'previousQualifier',t.bound_qualifier,
        'previousPendingQualifiers',t.pending_qualifiers,
        'previousOrigin',t.bound_origin,'previousPendingOrigins',t.pending_origins,'routeId',t.route_id,'ruleId',r.rule_id)
        into strict result
        from amux.app_api_apig_rules r join amux.app_api_apig_gateways g using(gateway_environment_id)
        join amux.app_api_apig_consumers c using(gateway_environment_id,caller_environment_id)
        join amux.app_api_apig_services s using(gateway_environment_id,target_environment_id)
        join amux.app_api_apig_routes t using(gateway_environment_id,target_environment_id,method,path)
        where r.edge_id=j.edge_id and r.revision=j.generation for update of t;
      -- A later lease can expire before writing. Keep every distinct
      -- candidate since the last ACK, returning the pre-lease snapshot.
      if not j.withdrawal and p_dns then
        update amux.app_api_apig_routes set pending_origins=pending_origins||jsonb_build_array(j.context->'originBinding')
          where gateway_environment_id=p_gateway and target_environment_id=e.target_app_environment_id
            and method=e.method and path=e.path and bound_origin is distinct from j.context->'originBinding'
            and not (pending_origins @> jsonb_build_array(j.context->'originBinding'));
      elsif not j.withdrawal and j.context->>'apigQualifier' is not null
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

create function amux.app_api_next_executor(p_gateway uuid,p_owner text,p_seconds integer,p_dns boolean)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare prior record; result jsonb; candidate record; e amux.app_api_environment_edges; s jsonb;
begin
  select due.id,due.edge_id,due.recheck_after,due.withdrawal,g.id source_id,w.id withdrawal_id
    into prior from amux.app_api_apig_jobs due
    join amux.app_api_apig_jobs g on g.id=coalesce(due.recheck_source_id,due.id)
      and g.edge_id=due.edge_id and not g.withdrawal and g.state='superseded'
    join amux.app_api_apig_rules r on r.edge_id=due.edge_id
    join amux.app_api_apig_jobs w on w.edge_id=r.edge_id and w.generation=r.revision
      and w.withdrawal and w.state='succeeded' and (not due.withdrawal or due.id=w.id)
    where r.origin_mode=p_dns and due.environment_id=p_gateway and due.recheck_after<=clock_timestamp()
    order by due.recheck_after,due.id limit 1;
  if found then
    perform amux.app_api_lock_environment_edge(prior.edge_id);
    -- A competing poll may already have scheduled a new withdrawal lease.
    -- Never consume the interrupted write's barrier before repair succeeds.
    perform from amux.app_api_apig_jobs due join amux.app_api_apig_jobs w on w.id=prior.withdrawal_id
      where due.id=prior.id and due.recheck_after=prior.recheck_after and w.state='succeeded'
      for update of due,w;
    if found then
      if amux.app_api_apig_repair(prior.source_id) then
        update amux.app_api_apig_jobs set recheck_after=null where id=prior.id and not withdrawal;
        update amux.app_api_apig_jobs set recheck_after=clock_timestamp()+interval '1 hour',
          recheck_source_id=prior.source_id where id=prior.withdrawal_id;
      elsif prior.withdrawal then
        -- A newer active grant ends periodic cleanup for the old intent.
        update amux.app_api_apig_jobs set recheck_after=null where id=prior.withdrawal_id;
      end if;
    end if;
  end if;
  result:=amux.app_api_claim_executor(p_gateway,p_owner,p_seconds,p_dns);
  if result is not null then return result; end if;

  -- Reconcile only current grant intents, including successful jobs whose
  -- serving deployment changed. Release locks on every skipped candidate.
  for candidate in select j.id,j.edge_id,j.generation from amux.app_api_apig_jobs j
      join amux.app_api_apig_rules r on r.edge_id=j.edge_id and r.revision=j.generation
      where r.origin_mode=p_dns and j.environment_id=p_gateway and not j.withdrawal and
        (j.state in ('queued','succeeded') or j.state='running' and j.lease_until<=clock_timestamp())
      order by j.created_at,j.id loop
    begin
      e:=amux.app_api_lock_environment_edge(candidate.edge_id);
      s:=amux.app_api_apig_context(e);
      if s is null then raise no_data_found; end if;
      update amux.app_api_apig_jobs set state='queued',context=s,lease_until=null,lease_token=null,lease_owner=null,
        interrupted=interrupted or state='running',acknowledged_at=null,publisher_snapshot_hash=null
        where id=candidate.id and generation=candidate.generation and context is distinct from s
          and (state in ('queued','succeeded') or state='running' and lease_until<=clock_timestamp());
      if not found then raise no_data_found; end if;
      return amux.app_api_claim_executor(p_gateway,p_owner,p_seconds,p_dns);
    exception when no_data_found then null;
    end;
  end loop;
  return null;
end $$;
revoke all on function amux.app_api_claim_executor(uuid,text,integer,boolean),
 amux.app_api_next_executor(uuid,text,integer,boolean) from public,anon,authenticated,service_role;
create or replace function amux.app_api_apig_claim(p_gateway uuid,p_owner text,p_seconds integer)
returns jsonb language sql security definer set search_path=pg_catalog as $$
 select amux.app_api_claim_executor(p_gateway,p_owner,p_seconds,false)
$$;
create or replace function amux.app_api_apig_next(p_gateway uuid,p_owner text,p_seconds integer)
returns jsonb language sql security definer set search_path=pg_catalog as $$
 select amux.app_api_next_executor(p_gateway,p_owner,p_seconds,false)
$$;
create function amux.app_api_apig_origin_next(p_gateway uuid,p_owner text,p_seconds integer)
returns jsonb language sql security definer set search_path=pg_catalog as $$
 select amux.app_api_next_executor(p_gateway,p_owner,p_seconds,true)
$$;
revoke all on function amux.app_api_apig_origin_next(uuid,text,integer) from public,anon,authenticated;
grant execute on function amux.app_api_apig_origin_next(uuid,text,integer) to service_role;

-- app_api_apig_finish first revalidates the full live context, immutable
-- route ID and shared service. Commit the DNS reference in that same ACK.
-- Withdrawal leaves shared references intact for sibling consumers.
create function amux.app_api_origin_ack() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 update amux.app_api_apig_routes t set bound_origin=new.context->'originBinding',pending_origins='[]'
   from amux.app_api_apig_rules r where r.edge_id=new.edge_id and r.origin_mode and r.revision=new.generation
     and (t.gateway_environment_id,t.target_environment_id,t.method,t.path)=
         (r.gateway_environment_id,r.target_environment_id,r.method,r.path)
     and t.bound_qualifier is null and t.bound_service_id is not null;
 if not found then raise no_data_found; end if;
 return new;
end $$;
revoke all on function amux.app_api_origin_ack() from public,anon,authenticated,service_role;
create trigger origin_ack after update of state on amux.app_api_apig_jobs
 for each row when (new.state='succeeded' and not new.withdrawal and new.context ? 'originBinding')
 execute function amux.app_api_origin_ack();

-- The legacy preparation RPC can insert an edge without staging a rule.
-- Check only actual inserts so replay and revocation stay available.
create function amux.app_api_require_origin_rule() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select from amux.app_api_apig_gateways where gateway_environment_id=new.gateway_environment_id)
   and exists(select from amux.app_secrets where app_environment_id=new.target_app_environment_id and kind='app_api_origin_key')
   and not exists(select from amux.app_api_apig_rules r where r.edge_id=new.id and r.origin_mode
      and (r.gateway_environment_id,r.caller_environment_id,r.target_environment_id,r.method,r.path)=
        (new.gateway_environment_id,new.caller_app_environment_id,new.target_app_environment_id,new.method,new.path))
 then raise exception 'app_api_origin_rule_required' using errcode='PT409'; end if;
 return new;
end $$;
revoke all on function amux.app_api_require_origin_rule() from public,anon,authenticated,service_role;
create trigger require_origin_rule after insert on amux.app_api_environment_edges
 for each row execute function amux.app_api_require_origin_rule();

create function amux.app_api_origin_service_pin() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select from amux.app_api_apig_rules where gateway_environment_id=new.gateway_environment_id
    and target_environment_id=new.target_environment_id and origin_mode)
 then raise check_violation; end if;
 return new;
end $$;
revoke all on function amux.app_api_origin_service_pin() from public,anon,authenticated,service_role;
create trigger origin_service_pin before update of service_id on amux.app_api_apig_services
 for each row when (old.service_id is not null and old.service_id is distinct from new.service_id)
 execute function amux.app_api_origin_service_pin();
