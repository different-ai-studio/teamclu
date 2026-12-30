-- Cloud API supplies the verified user. No actor, environment or gateway
-- can be selected via a client-provided SQL fragment or a default environment.
create function amux.app_api_apig_manage(p_action text,p_user uuid,p_target uuid,p_te uuid,p_edge uuid,
  p_gateway uuid,p_input jsonb,p_secret uuid,p_ciphertext text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  actor uuid; e amux.app_api_environment_edges; j amux.app_api_apig_jobs;
  status text; snapshot jsonb; is_apig boolean;
begin
  select x.id into actor from amux.apps a join amux.actors x on x.team_id=a.team_id
    where a.id=p_target and x.user_id=p_user and x.actor_type='member';
  if actor is null then raise exception 'app_api_forbidden' using errcode='PT403'; end if;
  if p_action='grant' then
    if jsonb_typeof(p_input) is distinct from 'object'
      or (p_input-'{callerAppId,callerAppEnvironmentId,operationId,method,path}'::text[]) <> '{}'::jsonb
      or not (p_input ?& '{callerAppId,callerAppEnvironmentId,operationId,method,path}'::text[])
      or p_input->>'path'='/internal/api/v1/teamclu-readiness'
    then raise exception 'invalid_grant' using errcode='PT422'; end if;
    perform amux.app_api_apig_grant(actor,(p_input->>'callerAppId')::uuid,
      (p_input->>'callerAppEnvironmentId')::uuid,p_target,p_te,(p_input->>'operationId')::uuid,
      p_input->>'method',p_input->>'path',p_edge,p_gateway,p_secret,p_ciphertext);
  elsif p_action is null or p_action not in ('get','revoke') then
    raise exception 'invalid_action' using errcode='PT422';
  end if;

  e:=amux.app_api_lock_environment_edge(p_edge);
  if (e.target_app_id,e.target_app_environment_id) is distinct from (p_target,p_te)
    then raise exception 'invalid_environment_pair' using errcode='PT404'; end if;
  snapshot:=amux.read_environment_snapshot(actor,p_target,p_te);
  if not amux.app_api_environment_admin(actor,snapshot) or (snapshot->>'teamId')::uuid is distinct from e.team_id
    then raise exception 'app_api_forbidden' using errcode='PT403'; end if;
  is_apig:=exists(select from amux.app_api_apig_rules where edge_id=p_edge);
  -- Keep the prior status and revoke paths for already-published B1 grants.
  if not is_apig and not e.scoped_projection then raise exception 'missing_edge' using errcode='PT404'; end if;
  if p_action='revoke' then perform amux.app_api_revoke_environment_edge(actor,p_edge); end if;
  if not is_apig then
    status:=amux.app_api_b1_grant_status(actor,p_target,p_te,p_edge);
  else
    select q.* into strict j from amux.app_api_apig_jobs q join amux.app_api_apig_rules r
      on q.edge_id=r.edge_id and q.generation=r.revision where q.edge_id=p_edge;
    status:=case
      -- A rollback invalidates the old denial even after the APIG ACK.
      when j.withdrawal and j.state='succeeded' and amux.app_api_apig_old_entries_clear(j.edge_id) and not exists(
        select from amux.app_api_apig_jobs prior where prior.edge_id=p_edge and not prior.withdrawal and prior.recheck_after is not null)
        then 'revocation_confirmed'
      when j.withdrawal then 'revoking'
      when j.context is null or j.context is distinct from amux.app_api_apig_context(e) then 'pending_deployment'
      when j.state='succeeded' then 'publication_confirmed'
      else 'accepted' end;
  end if;
  return jsonb_build_object('edgeId',p_edge,'status',status);
end $$;
revoke all on function amux.app_api_apig_manage(text,uuid,uuid,uuid,uuid,uuid,jsonb,uuid,text)
 from public,anon,authenticated;
grant execute on function amux.app_api_apig_manage(text,uuid,uuid,uuid,uuid,uuid,jsonb,uuid,text) to service_role;

-- Only a valid grant lease can read its own sealed key. The verified FC
-- qualifier must come from the physical binding, never from an App release
-- label, a default pointer, or client input. T6 populates this evidence.
create function amux.app_api_apig_material(p_job uuid,p_revision bigint,p_lease uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
begin
  if not amux.app_api_apig_current(p_job,p_revision,p_lease) then return null; end if;
  return (
    select jsonb_build_object(
      'secret',jsonb_build_object('id',s.id,'app_id',s.app_id,'app_environment_id',s.app_environment_id,
        'kind',s.kind,'credential_revision',s.credential_revision,'revoked_at',s.revoked_at,
        'encryption_version',s.encryption_version,'ciphertext',s.ciphertext),
      'backend',jsonb_build_object('accountId',f.account_id,'region',f.region,
        'functionName',f.evidence->>'functionName','qualifier',f.evidence->>'apigQualifier',
        'deploymentId',d.id,'appEnvironmentId',d.environment_id,'appId',e.target_app_id,'teamId',e.team_id))
    from amux.app_api_apig_jobs j
    join amux.app_api_environment_edges e on e.id=j.edge_id
    join amux.app_secrets s on s.id=(j.context#>>'{callerIdentity,secretId}')::uuid
      and s.app_id=e.caller_app_id and s.app_environment_id=e.caller_app_environment_id
      and s.revoked_at is null and s.encryption_version=2
      and s.credential_revision=(j.context#>>'{callerIdentity,revision}')::integer
    join amux.app_environment_deployments d on d.id=(j.context->>'targetDeploymentId')::uuid
      and d.environment_id=e.target_app_environment_id and d.status='succeeded'
    join amux.app_environment_bindings f on f.environment_id=d.environment_id
      and f.purpose='function' and f.manager='platform' and f.is_exclusive and f.external_id is not null
      and f.evidence->>'apigDeploymentId'=d.id::text and f.evidence->>'apigQualifier' is not null
    where j.id=p_job and not j.withdrawal
      and (select count(*) from amux.app_environment_bindings b
           where b.environment_id=d.environment_id and b.purpose='function')=1
  );
end $$;

-- A superseded grant can complete remotely after an absence ACK. Recheck
-- the withdrawal under the same pair lock. Never delete a newer grant.
create function amux.app_api_apig_repair(p_job uuid)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_api_environment_edges; edge uuid;
begin
  select edge_id into edge from amux.app_api_apig_jobs
    where id=p_job and not withdrawal and state='superseded';
  if not found then return false; end if;
  e:=amux.app_api_lock_environment_edge(edge);
  if e.revoked_at is null or exists(select from amux.app_api_environment_edges newer
    where (newer.gateway_environment_id,newer.caller_app_environment_id,newer.target_app_environment_id,
           newer.method,newer.path)=(e.gateway_environment_id,e.caller_app_environment_id,
           e.target_app_environment_id,e.method,e.path) and newer.revoked_at is null)
    then return false; end if;
  update amux.app_api_apig_jobs set state='queued',lease_token=null,lease_until=null,lease_owner=null,
    acknowledged_at=null,publisher_snapshot_hash=null where edge_id=edge and withdrawal and (state<>'running' or lease_until<=clock_timestamp());
  return found;
end $$;
revoke all on function amux.app_api_apig_material(uuid,bigint,uuid),amux.app_api_apig_repair(uuid)
  from public,anon,authenticated;
grant execute on function amux.app_api_apig_material(uuid,bigint,uuid),amux.app_api_apig_repair(uuid) to service_role;

-- If a process dies between writing APIG and noticing a concurrent revoke,
-- remove the grant immediately, then verify once more after its old lease.

create index apig_interrupted on amux.app_api_apig_jobs(environment_id,recheck_after)
  where recheck_after is not null;
create function amux.app_api_apig_next(p_gateway uuid,p_owner text,p_seconds integer)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare prior record; grant_job uuid;
begin
  select id,edge_id,recheck_after into prior from amux.app_api_apig_jobs where environment_id=p_gateway
    and recheck_after<=clock_timestamp() and exists(select from amux.app_api_apig_jobs w
      where w.edge_id=app_api_apig_jobs.edge_id and w.withdrawal and w.state='succeeded') order by recheck_after,id limit 1;
  if found then
    perform amux.app_api_lock_environment_edge(prior.edge_id);
    update amux.app_api_apig_jobs set recheck_after=null where id=prior.id and recheck_after=prior.recheck_after;
    if found then
      -- Only interrupted grants need drift checks. Stop on a newer intent.
      select id into grant_job from amux.app_api_apig_jobs where edge_id=prior.edge_id and not withdrawal;
      if amux.app_api_apig_repair(grant_job) then
        update amux.app_api_apig_jobs set recheck_after=clock_timestamp()+interval '1 hour'
          where edge_id=prior.edge_id and withdrawal;
      end if;
    end if;
  end if;
  return amux.app_api_apig_claim(p_gateway,p_owner,p_seconds);
end $$;
revoke all on function amux.app_api_apig_next(uuid,text,integer)
  from public,anon,authenticated,service_role;
grant execute on function amux.app_api_apig_next(uuid,text,integer) to service_role;
