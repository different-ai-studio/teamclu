-- A1 has a single writer. Keep app_lifecycle_exclusive even after draining.
alter table amux.app_lifecycle_operations
  add column environment_id uuid,
  add column generation bigint,
  add column attempt_id uuid,
  add column reserved boolean not null default false,
  add column result_hash text,
  add column request_hash text,
  add foreign key(app_id,environment_id) references amux.app_environments(app_id,id),
  add foreign key(environment_id,attempt_id) references amux.app_environment_deployments(environment_id,id),
  add check ((environment_id is null and generation is null and attempt_id is null) or
    (environment_id is not null and generation is not null and generation>0 and (kind='deploy')=(attempt_id is not null)));
create unique index environment_lifecycle_exclusive on amux.app_lifecycle_operations(environment_id)
  where environment_id is not null and status<>'succeeded';
create unique index environment_lifecycle_token on amux.app_lifecycle_operations(app_id,token)
  where environment_id is not null and token is not null;

-- All admission paths lock apps before resolving the permanent mapping.
create function amux.lock_initial_environment(aid uuid) returns amux.app_environments
language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments;
begin
  perform from amux.apps where id=aid for update;
  if not found then return null; end if;
  select env.* into e from amux.app_environment_migrations m join amux.app_environments env
    on env.id=m.initial_environment_id and env.app_id=m.app_id
    where m.app_id=aid and m.phase='active' for update of env;
  if e.id is not null and e.lifecycle<>'active' then
    raise exception 'lifecycle_conflict' using errcode='55000';
  end if;
  return e;
end $$;

create function amux.check_environment_replacement(e amux.app_environments,admitted_generation bigint) returns void
language plpgsql set search_path=pg_catalog as $$
begin
  -- In-place LATEST updates cannot preserve an unverified retained instance.
  if e.current_deployment_id is not null and not exists (
    select from amux.app_environment_deployments d join amux.app_environment_migrations m on m.initial_environment_id=d.environment_id
    where d.id=e.current_deployment_id and d.environment_id=e.id and
      (d.generation>0 or (
        m.checkpoint->>'rollbackDeploymentId'=d.id::text
        and m.checkpoint->'recoveryGeneration'=to_jsonb(admitted_generation)
        and m.checkpoint->>'recoveryEvidenceHash' ~ '^[0-9a-f]{64}$'
        and (m.checkpoint->>'recovery'='retained_instance' or
          (d.recoverable and m.checkpoint->>'recovery'='verified'))))
  ) then raise exception 'replacement_blocked' using errcode='55000'; end if;
end $$;

-- An independent external verifier attests an independent recovery point or
-- tested switch-back. Never infer this from a running instance alone.
create function amux.record_environment_recovery(p_app uuid,p_environment uuid,p_deployment uuid,
  p_generation bigint,p_kind text,p_evidence_hash text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments;
begin
  e:=amux.lock_initial_environment(p_app);
  if e.id is null or e.id is distinct from p_environment or e.generation is distinct from p_generation
    or e.current_deployment_id is distinct from p_deployment or coalesce(p_kind,'') not in ('verified','retained_instance')
    or coalesce(p_evidence_hash,'') !~ '^[0-9a-f]{64}$' or exists(
      select from amux.app_lifecycle_operations where app_id=p_app and status<>'succeeded'
    ) then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  update amux.app_environment_deployments set recoverable=p_kind='verified'
    where environment_id=e.id and id=p_deployment and generation=0 and status='succeeded' and verified_at is not null;
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  update amux.app_environment_migrations set checkpoint=checkpoint||jsonb_build_object(
    'recovery',p_kind,'recoveryGeneration',p_generation,'rollbackDeploymentId',p_deployment,'recoveryEvidenceHash',p_evidence_hash)
    where app_id=p_app;
end $$;
revoke all on function amux.record_environment_recovery(uuid,uuid,uuid,bigint,text,text) from public,anon,authenticated;
grant execute on function amux.record_environment_recovery(uuid,uuid,uuid,bigint,text,text) to service_role;

create function amux.assert_environment_fence(p_app uuid,p_environment uuid,p_op uuid,p_generation bigint)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; o amux.app_lifecycle_operations;
begin
  e:=amux.lock_initial_environment(p_app);
  select * into o from amux.app_lifecycle_operations where id=p_op and app_id=p_app
    and environment_id=p_environment and generation=p_generation and status in ('pending','running') for update;
  if not found or e.id is distinct from p_environment or e.generation is distinct from p_generation or
    (o.lease_until is not null and o.lease_until<=clock_timestamp()) or
    (o.kind='deploy' and (e.latest_attempt_id is distinct from o.attempt_id or not exists (
      select from amux.apps where id=p_app and deploy_token=o.token and deploy_attempt_id=o.attempt_id))) then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  -- Reservation advances the generation once. Every provider check and
  -- finalization must still see evidence from that exact admission.
  if o.kind='deploy' then perform amux.check_environment_replacement(e,o.generation-1); end if;
end $$;

-- Existing claim/save/finish RPCs and the legacy worker all mutate this row.
-- Reject stale writes even when a caller omits a precheck. NOWAIT prevents
-- reverse lock acquisition by UPDATEs that have already locked the child.
create function amux.guard_environment_operation() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments;
begin
  perform from amux.apps where id=new.app_id for update nowait;
  e:=amux.lock_initial_environment(new.app_id);
  if tg_op='INSERT' and e.id is not null and new.kind<>'deploy' then
    update amux.app_environments set generation=generation+1 where id=e.id
      returning id,generation into new.environment_id,new.generation;
    return new;
  end if;
  if (tg_op='UPDATE' and row(old.app_id,old.kind,old.environment_id,old.generation,old.attempt_id,old.token)
       is distinct from row(new.app_id,new.kind,new.environment_id,new.generation,new.attempt_id,new.token))
    or e.id is distinct from new.environment_id
    or (e.id is not null and e.generation is distinct from new.generation) then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  if e.id is null or tg_op='INSERT' then return new; end if;
  if old.status='succeeded' or
     (old.kind='undeploy' and old.status='running' and old.lease_until<=clock_timestamp()
       and new.lease_owner is not distinct from old.lease_owner and not (old.in_flight and new.in_flight and new.status='failed')) then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  if new.kind='delete' and new.status='succeeded' and old.in_flight then
    raise exception 'provider_outcome_unknown' using errcode='55000';
  end if;
  if new.kind='deploy' and new.status='succeeded' and not exists (
    select from amux.app_environment_deployments where id=new.attempt_id and status in ('failed','cancelled','succeeded')
  ) then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  if new.kind='undeploy' and new.status='succeeded' then
    update amux.app_environments set current_deployment_id=null where id=e.id;
  end if;
  return new;
end $$;
create trigger guard_environment_operation before insert or update on amux.app_lifecycle_operations
  for each row execute function amux.guard_environment_operation();

alter function amux.cancel_app_deploy_preflight(uuid,text) rename to legacy_cancel_app_deploy_preflight;
create function amux.cancel_app_deploy_preflight(p_app_id uuid,p_token text) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; o amux.app_lifecycle_operations;
begin
  e:=amux.lock_initial_environment(p_app_id);
  if e.id is null then return amux.legacy_cancel_app_deploy_preflight(p_app_id,p_token); end if;
  select * into o from amux.app_lifecycle_operations where app_id=p_app_id and token=p_token
    and (reserved or (lease_until<=clock_timestamp() and kind='deploy'))
    and status='pending' and not in_flight and generation=e.generation and environment_id=e.id for update;
  if not found then return false; end if;
  update amux.app_environment_deployments set status='cancelled',finished_at=clock_timestamp() where id=o.attempt_id;
  update amux.apps set deploy_token=null where id=p_app_id and deploy_token=p_token;
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  update amux.app_lifecycle_operations set status='succeeded',updated_at=clock_timestamp() where id=o.id;
  return true;
end $$;

create function amux.reserve_environment_deploy(p_app uuid,p_environment uuid,p_previous text,p_token text,p_attempt uuid,
  p_status text default null,p_user_id uuid default null) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; a amux.apps; o amux.app_lifecycle_operations;
begin
  e:=amux.lock_initial_environment(p_app);
  select * into a from amux.apps where id=p_app;
  if e.id is null or e.id is distinct from p_environment or nullif(p_token,'') is null or p_attempt is null
    or a.copy_deployment_pending or a.deploy_token is distinct from p_previous or a.fc_status is distinct from p_status
    or coalesce(a.fc_status,'not_deployed') not in ('not_deployed','live','uninstalled','deploy_error') then
    raise exception 'lifecycle_conflict' using errcode='55000';
  end if;
  select * into o from amux.app_lifecycle_operations where app_id=p_app and status<>'succeeded' for update;
  if found then
    if o.kind<>'deploy' or o.in_flight or o.lease_until is null or o.token is distinct from p_previous then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
    if o.lease_until>clock_timestamp() then
      if o.reserved and p_token=o.token and p_attempt=o.attempt_id then
        perform amux.assert_environment_fence(p_app,p_environment,o.id,o.generation);
        return o.id;
      end if;
      raise exception 'lifecycle_conflict' using errcode='55000';
    end if;
    if not amux.cancel_app_deploy_preflight(p_app,p_previous) then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
  elsif p_previous is not null then raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  -- A same-operation retry above checks its original generation. New
  -- reservations (including expired lease replacement) require fresh proof.
  perform amux.check_environment_replacement(e,e.generation);
  if exists(select from amux.app_lifecycle_operations where app_id=p_app and token=p_token) then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  insert into amux.app_environment_deployments(id,environment_id,status,generation,actor_id,idempotency_key)
    values(p_attempt,e.id,'pending',e.generation+1,
      (select id from amux.actors where team_id=a.team_id and user_id=p_user_id order by id limit 1),p_attempt::text);
  update amux.app_environments set generation=generation+1,latest_attempt_id=p_attempt where id=e.id;
  update amux.apps set deploy_token=p_token,deploy_attempt_id=p_attempt where id=p_app;
  insert into amux.app_lifecycle_operations(app_id,kind,token,environment_id,generation,attempt_id,reserved,lease_until,snapshot)
    values(p_app,'deploy',p_token,e.id,e.generation+1,p_attempt,true,clock_timestamp()+interval '10 minutes',
      jsonb_build_object('appId',a.id,'callerUserId',p_user_id,'slug',a.slug,'functionName',a.fc_function_name,'oauthClientId',a.oauth_client_id))
    returning * into o;
  return o.id;
end $$;

alter function amux.begin_app_lifecycle(uuid,text,text,text) rename to legacy_begin_app_lifecycle;
create function amux.begin_app_lifecycle(p_app_id uuid,p_kind text,p_token text default null,p_origin_domain text default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; o amux.app_lifecycle_operations;
begin
  e:=amux.lock_initial_environment(p_app_id);
  if e.id is not null then
    select * into o from amux.app_lifecycle_operations where app_id=p_app_id and status<>'succeeded' for update;
    if p_kind='deploy' then
      if not found or not o.reserved or o.token is distinct from p_token then
        raise exception 'stale_environment_operation' using errcode='55000';
      end if;
      perform amux.assert_environment_fence(p_app_id,e.id,o.id,e.generation);
      update amux.app_environment_deployments set status='running' where id=o.attempt_id;
      update amux.app_lifecycle_operations set reserved=false,updated_at=clock_timestamp()
        where id=o.id returning * into o;
      return to_jsonb(o);
    end if;
    if o.kind='deploy' and not o.in_flight and o.lease_until<=clock_timestamp() then perform amux.cancel_app_deploy_preflight(p_app_id,o.token); end if;
    if p_kind='delete' and e.current_deployment_id is not null then
      raise exception 'lifecycle_conflict' using errcode='55000';
    end if;
    if exists(select from amux.app_copy_jobs where p_app_id in (source_app_id,target_app_id) and status not in ('failed','succeeded')) then
      raise exception 'lifecycle_conflict' using errcode='55000';
    end if;
  end if;
  return amux.legacy_begin_app_lifecycle(p_app_id,p_kind,p_token,p_origin_domain);
end $$;

-- Only the in-transaction completion path can publish live state. Preflight
-- writes the pending attempt first. Failed daemon builds are committed in the
-- same UPDATE that clears their token and invokes release_failed_app_build.
create function amux.guard_environment_projection() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; o amux.app_lifecycle_operations; published boolean;
begin
  -- Changing only display defaults never redirects a lifecycle operation.
  if tg_op='UPDATE' and (to_jsonb(old)-'default_environment_id'-'default_work_environment_id')
     = (to_jsonb(new)-'default_environment_id'-'default_work_environment_id') then return new; end if;
  e:=amux.lock_initial_environment(old.id);
  if e.id is null then return coalesce(new,old); end if;
  select * into o from amux.app_lifecycle_operations where app_id=old.id and environment_id=e.id
    and generation=e.generation and status<>'succeeded';
  if tg_op='DELETE' then
    if o.kind is distinct from 'delete' or not o.in_flight or o.status<>'running' or e.current_deployment_id is not null then
      raise exception 'lifecycle_conflict' using errcode='55000';
    end if;
    return old;
  end if;
  if new.copy_deployment_pending is distinct from old.copy_deployment_pending and o.id is not null then
    raise exception 'lifecycle_conflict' using errcode='55000';
  end if;
  if row(new.fc_status,new.deploy_token,new.deploy_attempt_id,new.fc_function_name,new.fc_region,new.fc_endpoint,
    new.deployed_revision,new.git_commit_sha,new.runtime,new.start_spec,new.artifact_verification,new.deployed_auth_mode,
    new.deployed_type,new.env_deployed_at,new.deploy_started_at,new.deploy_use_app_code_domain,new.uses_app_code_domain)
    is not distinct from
    row(old.fc_status,old.deploy_token,old.deploy_attempt_id,old.fc_function_name,old.fc_region,old.fc_endpoint,
    old.deployed_revision,old.git_commit_sha,old.runtime,old.start_spec,old.artifact_verification,old.deployed_auth_mode,
    old.deployed_type,old.env_deployed_at,old.deploy_started_at,old.deploy_use_app_code_domain,old.uses_app_code_domain)
  then return new; end if;
  published:=row(new.deployed_revision,new.git_commit_sha,new.runtime,new.start_spec,new.artifact_verification,
    new.deployed_auth_mode,new.deployed_type,new.env_deployed_at,new.uses_app_code_domain) is distinct from
    row(old.deployed_revision,old.git_commit_sha,old.runtime,old.start_spec,old.artifact_verification,
    old.deployed_auth_mode,old.deployed_type,old.env_deployed_at,old.uses_app_code_domain);
  if not published and new.fc_status in ('uninstalling','uninstall_failed','uninstalled') and new.deploy_token is null
    and row(new.fc_region,new.fc_function_name,new.deploy_attempt_id) is not distinct from row(old.fc_region,old.fc_function_name,old.deploy_attempt_id)
    and (new.fc_endpoint is null or new.fc_endpoint is not distinct from old.fc_endpoint)
    and (o.kind='undeploy' or (new.fc_status='uninstalled' and exists(
      select from amux.app_lifecycle_operations where environment_id=e.id and generation=e.generation
      and kind='undeploy' and status='succeeded' and old.fc_status='uninstalling'))) then return new; end if;
  if not published and new.fc_endpoint is not distinct from old.fc_endpoint and old.deploy_token is null
    and new.deploy_token is not null and new.fc_status is not distinct from old.fc_status
    and new.deploy_attempt_id=e.latest_attempt_id and exists(select from amux.app_environment_deployments
      where id=e.latest_attempt_id and generation=e.generation and status='pending')
  then return new; end if;
  if o.kind='deploy' and o.attempt_id=e.latest_attempt_id and o.token=old.deploy_token and
     o.attempt_id=old.deploy_attempt_id and o.attempt_id=new.deploy_attempt_id then
    if o.result_hash is not null and new.deploy_token is null and new.fc_status in ('live','deploy_error') then return new; end if;
    if not published and new.fc_endpoint is not distinct from old.fc_endpoint
       and (new.fc_status='awaiting_build' or row(old.fc_function_name,old.fc_region) is not distinct from row(new.fc_function_name,new.fc_region)) then
      if new.deploy_token is null and exists(select from amux.app_environment_deployments
          where id=o.attempt_id and status='cancelled') then return new; end if;
      if not o.reserved and not o.in_flight then
        if new.fc_status='deploy_error' and new.deploy_token is null then
          update amux.app_environment_deployments set status='failed',finished_at=clock_timestamp(),error_code='build_failed'
            where id=o.attempt_id;
          return new;
        end if;
        -- Keep the short reservation lease through upload credential minting.
        -- An abandoned start can be reclaimed, a late handle cannot publish.
        if new.deploy_token=o.token and new.fc_status='awaiting_build'
          and coalesce(old.fc_status,'not_deployed') in ('not_deployed','live','deploy_error','uninstalled') then
          perform amux.assert_environment_fence(old.id,e.id,o.id,e.generation);
          update amux.app_lifecycle_operations set lease_until=null where id=o.id;
          return new;
        end if;
        if new.deploy_token=o.token and new.fc_status='building' and old.fc_status='awaiting_build' then return new; end if;
        if new.deploy_token=o.token and new.fc_status='deploying' and old.fc_status in ('awaiting_build','building') then
          perform amux.assert_environment_fence(old.id,e.id,o.id,e.generation);
          update amux.app_lifecycle_operations set in_flight=true,updated_at=clock_timestamp() where id=o.id;
          return new;
        end if;
      end if;
    end if;
  end if;
  raise exception 'stale_environment_operation' using errcode='55000';
end $$;
create trigger zz_environment_projection before update or delete on amux.apps
  for each row execute function amux.guard_environment_projection();

-- Stage 2A retains all existing installation, enrollment, evidence and ACK
-- checks. Its live UPDATE and finish RPC must run inside this transaction.
create function amux.commit_environment_deploy(p_op uuid,p_generation bigint,p_result jsonb)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_lifecycle_operations; e amux.app_environments; a amux.apps;
  d jsonb:=p_result->'deployment'; gateway jsonb:=p_result->'gateway';
  fingerprint text:=encode(sha256(convert_to(p_result::text,'UTF8')),'hex');
  success boolean:=p_result->>'status'='succeeded';
begin
  select * into o from amux.app_lifecycle_operations where id=p_op and kind='deploy' and generation=p_generation;
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  e:=amux.lock_initial_environment(o.app_id);
  select * into o from amux.app_lifecycle_operations where id=p_op for update;
  select * into a from amux.apps where id=o.app_id;
  if o.status='succeeded' and o.result_hash=fingerprint and success and e.generation=o.generation and
     e.current_deployment_id=o.attempt_id and e.id=o.environment_id then return; end if;
  perform amux.assert_environment_fence(o.app_id,o.environment_id,p_op,p_generation);
  if o.reserved or not o.in_flight or a.fc_status is distinct from 'deploying'
    or p_result->>'token' is distinct from o.token or p_result->>'attempt' is distinct from o.attempt_id::text
    or coalesce(p_result->>'status','') not in ('succeeded','failed')
    or (success and (nullif(btrim(d->>'fc_endpoint'),'') is null or d->>'fc_status' is distinct from 'live'
      or (d->>'runtime' is distinct from 'container' and o.snapshot->>'archiveAttemptId' is distinct from o.attempt_id::text)
      or coalesce(p_result->>'requestHash','') !~ '^[0-9a-f]{64}$')) then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  update amux.app_lifecycle_operations set result_hash=fingerprint,request_hash=p_result->>'requestHash' where id=p_op;
  update amux.app_environment_deployments set status=p_result->>'status',finished_at=clock_timestamp(),
    error_code=case when not success then 'deploy_failed' end,
    verified_at=case when success then clock_timestamp() end,
    source_ref=p_result->>'revision',git_sha=d->>'git_commit_sha',
    artifact_digest=case when p_result->>'revision' like 'sha256:%' then p_result->>'revision' end,
    config_ref=encode(sha256(convert_to(jsonb_build_array(d->'deployed_auth_mode',d->'deployed_type',
      d->'env_deployed_at',d->'runtime',d->'start_spec')::text,'UTF8')),'hex')
    where id=o.attempt_id and environment_id=e.id and generation=p_generation and status='running';
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  if success then
    update amux.app_environments set current_deployment_id=o.attempt_id where id=e.id;
    if gateway is not null then
      perform amux.app_api_stage_one_finalize_deploy((gateway->>'p_environment_id')::uuid,a.id,
        (gateway->>'p_user_id')::uuid,o.id,o.token,gateway->>'p_function_name',o.attempt_id,
        gateway->>'p_build_revision',nullif(gateway->'p_caller','null'),nullif(gateway->'p_signing_key','null'),
        gateway->'p_evidence',d);
      return;
    end if;
    update amux.apps set fc_status='live',uses_app_code_domain=(d->>'uses_app_code_domain')::boolean,
      fc_endpoint=d->>'fc_endpoint',deployed_revision=coalesce(d->>'deployed_revision',p_result->>'revision'),
      git_commit_sha=d->>'git_commit_sha',runtime=d->>'runtime',start_spec=d->'start_spec',
      artifact_verification=nullif(d->'artifact_verification','null'),deployed_auth_mode=d->>'deployed_auth_mode',
      deployed_type=d->>'deployed_type',env_deployed_at=(d->>'env_deployed_at')::timestamptz,
      org_id=coalesce((d->>'org_id')::uuid,a.org_id),provision_error=null,deploy_token=null,
      deploy_use_app_code_domain=null,deploy_started_at=null,updated_at=clock_timestamp() where id=a.id;
  else
    update amux.apps set fc_status='deploy_error',deploy_token=null,deploy_started_at=null,deploy_use_app_code_domain=null,
      provision_error='Deployment failed',updated_at=clock_timestamp() where id=a.id;
  end if;
  perform amux.finish_app_lifecycle(o.id,o.token);
end $$;

-- Snapshot the authorized projection in the commit transaction. An old
-- request must never receive the result of a later generation.
create function amux.finalize_environment_deploy(p_op uuid,p_generation bigint,p_result jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform amux.commit_environment_deploy(p_op,p_generation,p_result);
  return (select to_jsonb(a) from amux.apps a join amux.app_lifecycle_operations o on a.id=o.app_id where o.id=p_op);
end $$;

create function amux.replay_environment_deploy(p_app uuid,p_environment uuid,p_token text,p_request_hash text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments;
begin
  e:=amux.lock_initial_environment(p_app);
  return (select to_jsonb(a) from amux.apps a join amux.app_lifecycle_operations o on a.id=o.app_id
    where a.id=p_app and e.id=p_environment and o.environment_id=e.id and o.generation=e.generation
      and o.attempt_id=e.current_deployment_id and o.token=p_token and o.request_hash=p_request_hash
      and o.status='succeeded' and a.deploy_token is null and a.fc_status='live');
end $$;

-- A1 keeps the original tables, including the single cron CAS cursor. Use
-- the same app lock as cutover for UPDATE/DELETE as well as fresh inserts.
create function amux.serialize_environment_write() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare ids uuid[]; aid uuid; e amux.app_environments;
begin
  if tg_table_name='app_delegations' then
    select array_agg(id) into ids from amux.apps where created_by_user_id in (old.principal_user_id,new.principal_user_id)
      or id in (select app_id from amux.app_grants where principal_user_id in (old.principal_user_id,new.principal_user_id));
  elsif tg_table_name='app_copy_jobs' then
    ids:=array[old.source_app_id,old.target_app_id,new.source_app_id,new.target_app_id];
  else
    ids:=array[old.app_id,new.app_id];
  end if;
  for aid in select id from amux.apps where id=any(ids) order by id for update nowait loop
    -- Shared delegation changes serialize but must remain revocable.
    if tg_table_name='app_delegations' then continue; end if;
    e:=amux.lock_initial_environment(aid);
    if e.id is not null and exists(select from amux.app_lifecycle_operations where app_id=aid
      and status<>'succeeded' and (kind='delete' or (tg_table_name='app_copy_jobs' and kind='undeploy')))
      and not (tg_op='DELETE' and tg_table_name in ('app_secrets','app_forge_repos')) then
      raise exception 'lifecycle_conflict' using errcode='55000';
    end if;
  end loop;
  return coalesce(new,old);
end $$;
do $$
declare t text;
begin
  foreach t in array array['app_copy_jobs','app_env_vars','app_secrets','app_forge_repos','app_cron_jobs','app_grants','app_links','app_member_access','app_delegations']
  loop
    execute format('create trigger serialize_environment_write before insert or update or delete on amux.%I
      for each row execute function amux.serialize_environment_write()',t);
  end loop;
end $$;

revoke all on function amux.legacy_begin_app_lifecycle(uuid,text,text,text),amux.legacy_cancel_app_deploy_preflight(uuid,text),
 amux.lock_initial_environment(uuid),amux.check_environment_replacement(amux.app_environments,bigint),
 amux.guard_environment_operation(),amux.guard_environment_projection(),amux.serialize_environment_write()
 from public,anon,authenticated,service_role;
revoke all on function amux.begin_app_lifecycle(uuid,text,text,text),amux.cancel_app_deploy_preflight(uuid,text),
 amux.assert_environment_fence(uuid,uuid,uuid,bigint),amux.reserve_environment_deploy(uuid,uuid,text,text,uuid,text,uuid),
 amux.commit_environment_deploy(uuid,bigint,jsonb),amux.finalize_environment_deploy(uuid,bigint,jsonb),
 amux.replay_environment_deploy(uuid,uuid,text,text)
 from public,anon,authenticated;
grant execute on function amux.begin_app_lifecycle(uuid,text,text,text),amux.cancel_app_deploy_preflight(uuid,text),
 amux.assert_environment_fence(uuid,uuid,uuid,bigint),amux.reserve_environment_deploy(uuid,uuid,text,text,uuid,text,uuid),
 amux.commit_environment_deploy(uuid,bigint,jsonb),amux.finalize_environment_deploy(uuid,bigint,jsonb),
 amux.replay_environment_deploy(uuid,uuid,text,text)
 to service_role;
