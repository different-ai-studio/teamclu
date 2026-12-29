-- Install only after the additive migration and independent ACL check.
-- Single atomic statement as the original owner in the approved CREATE window.
-- PG17 pg_get_functiondef hashes pin both sides. No ownership or ACL changes.
do $b1_entrypoints$
declare
  op regprocedure:='amux.environment_operation(uuid,uuid,uuid,text,jsonb)';
  fence regprocedure:='amux.assert_environment_fence(uuid,uuid,uuid,bigint)';
begin
  perform pg_catalog.pg_advisory_xact_lock(op::oid::bigint);
  if not has_schema_privilege(current_user,'amux','create')
    or exists(select from pg_proc p where p.oid in (op,fence)
      and (p.proowner<>current_user::regrole or not has_function_privilege('service_role',p.oid,'execute')
        or has_function_privilege('anon',p.oid,'execute') or has_function_privilege('authenticated',p.oid,'execute')))
    then raise exception 'b1_owner_precheck' using errcode='42501'; end if;
  if md5(pg_get_functiondef(op))<>'e88ed524b7bf721ea459e4f45e333985'
    or md5(pg_get_functiondef(fence))<>'9ff80fe3ef3b218ad37970f03cd8aeab'
    then raise exception 'b1_definition_mismatch' using errcode='55000'; end if;
  if exists(select from unnest(array[
      'amux.app_api_b1_record(uuid,jsonb)',
      'amux.app_api_b1_lock(uuid,uuid)',
      'amux.app_api_b1_scope_allowed(uuid,uuid,text,uuid)',
      'amux.app_api_b1_scope_allowed(uuid,uuid,text,uuid,text)']) sig
    join pg_proc p on p.oid=sig::regprocedure
    where not has_function_privilege(current_user,p.oid,'execute') or not p.prosecdef
      or p.proowner<>(select relowner from pg_class where oid='amux.app_api_deploy_scopes'::regclass)
      or exists(select from unnest(array['anon','authenticated','service_role']) r
        where has_function_privilege(r,p.oid,'execute')))
    then raise exception 'b1_owner_precheck' using errcode='42501'; end if;

create or replace function amux.assert_environment_fence(p_app uuid,p_environment uuid,p_op uuid,p_generation bigint)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare
  scoped boolean:=amux.app_api_b1_lock(p_app,p_environment);
  o amux.app_environment_operations; s jsonb;
begin
  select * into o from amux.app_environment_operations where id=p_op;
  if not found then
    perform amux.assert_initial_environment_fence(p_app,p_environment,p_op,p_generation);
    return;
  end if;
  if (o.app_id,o.environment_id,o.generation) is distinct from (p_app,p_environment,p_generation) then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  s:=amux.read_environment_snapshot(o.actor_id,p_app,p_environment);
  select * into o from amux.app_environment_operations where id=p_op for update;
  if not found or o.finished_at is not null or o.lease_until<=clock_timestamp()
    or (scoped and o.kind='deploy' and amux.app_api_b1_scope_allowed(p_app,p_environment,o.kind,o.id,null::text) is not true)
    or s->>'generation' is distinct from o.generation::text or s->>'bindingRevision' is distinct from o.binding_revision::text
    or s->>'effectiveRole' is distinct from 'admin' or s->>'lifecycle'<>'active' or (s->>'frozen')::boolean
    or (s->>'protected')::boolean
    or exists(select from amux.environment_gateway_dependencies where app_id=p_app)
    or (o.kind='deploy' and not exists(select from amux.app_environments where id=p_environment and latest_attempt_id=o.attempt_id))
    then raise exception 'stale_environment_operation' using errcode='55000'; end if;
end $$;

create or replace function amux.environment_operation(p_user uuid,p_app uuid,p_environment uuid,p_action text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  scoped boolean:=amux.app_api_b1_lock(p_app,p_environment);
  a amux.apps; e amux.app_environments; o amux.app_environment_operations;
  actor uuid; s jsonb; projection_data jsonb; result jsonb; v amux.app_environment_variables;
  k text:=p_input->>'key'; stamp timestamptz;
  op_kind text:=p_input->>'kind'; d jsonb:=p_input->'deployment';
  terminal text:=p_input->>'status'; digest text:=encode(sha256(convert_to(p_input::text,'UTF8')),'hex');
begin
  select * into a from amux.apps where id=p_app and multi_environment_enabled_at is not null for update;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  select id into actor from amux.actors where team_id=a.team_id and user_id=p_user;
  s:=amux.read_environment_snapshot(actor,p_app,p_environment);
  if s->>'effectiveRole'='none' or s->>'lifecycle'<>'active' then raise exception 'not_found' using errcode='PT404'; end if;
  if not coalesce(s->>'effectiveRole'='admin' or p_action='runtime' or
      (p_action='list' and s->>'effectiveRole'='write'),false) then raise exception 'forbidden' using errcode='PT403'; end if;
  -- Protected environments can prepare drafts, never publish directly.
  if (s->>'protected')::boolean and p_action not in ('runtime','read','list','put','delete') then
    raise exception 'protected_environment' using errcode='PT409';
  end if;
  if (s->>'frozen')::boolean or a.copy_deployment_pending
    or not exists(select from amux.app_secret_mode where singleton and enabled for share)
    or exists(select from amux.environment_gateway_dependencies where app_id=p_app)
    -- V1 remains unconditional. Legacy associations can pass only for
    -- deploy admission or continuations checked against that operation.
    or (exists(select from amux.app_environment_gateways where app_id=p_app) and
      (not scoped or not coalesce((p_action='begin' and op_kind='deploy')
        or p_action in ('assert','upload','uploaded','building','claim','cancel','rejectUpload','buildFailed','finish','replay'),false)))
    or exists(select from amux.app_lifecycle_operations where app_id=p_app and status<>'succeeded')
    or (p_action in ('begin','put','delete') and exists(select from amux.app_environment_drains where app_id=p_app))
    then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
  select * into strict e from amux.app_environments where id=p_environment and app_id=p_app;
  select projection into projection_data from amux.app_environment_runtime where environment_id=e.id for update;
  if not found then raise exception 'runtime_missing' using errcode='PT409'; end if;
  select * into o from amux.app_environment_operations where environment_id=e.id and finished_at is null for update;
  if p_action in ('read','runtime') then
    result:=projection_data||jsonb_build_object('environment_code',e.code,'deploy_attempt_id',e.latest_attempt_id,
      'deploy_token',null,'deploy_started_at',null,'deploy_use_app_code_domain',null,'provision_error',null);
    if p_action='read' and o.kind='deploy' then
      result:=result||jsonb_build_object('deploy_token',o.token,'deploy_started_at',o.started_at,
        'deploy_use_app_code_domain',o.snapshot->'useAppCodeDomain');
      if o.state in ('awaiting_build','building','deploying') then result:=result||jsonb_build_object('fc_status',o.state); end if;
    end if;
    return jsonb_build_object('projection',result,'revision',s->>'revision','branch',e.branch,
      'operation',case when p_action='read' and o.id is not null then amux.operation_fence(o) end,
      'state',o.state,'snapshot',case when p_action='read' then o.snapshot end);
  elsif p_action='list' then
    return jsonb_build_object('canWrite',s->>'effectiveRole'='admin','items',coalesce(
      (select jsonb_agg(jsonb_build_object('key',key,'value',value,'is_secret',is_secret,'updated_at',updated_at) order by key)
       from amux.app_environment_variables where environment_id=e.id),'[]'::jsonb));
  elsif p_action in ('put','delete') then
    stamp:=clock_timestamp();
    if p_action='put' then
      if (select count(*) from amux.app_environment_variables where environment_id=e.id and key<>k)>=100 then
        raise exception 'variable_limit' using errcode='PT400';
      end if;
      insert into amux.app_environment_variables(app_id,environment_id,key,is_secret,value,ciphertext,updated_by_user_id,updated_at)
        values(a.id,e.id,k,(p_input->>'is_secret')::boolean,p_input->>'value',p_input->>'ciphertext',p_user,stamp)
        on conflict(environment_id,key) do update set value=excluded.value,ciphertext=excluded.ciphertext,
          is_secret=excluded.is_secret,updated_by_user_id=p_user,updated_at=stamp returning * into v;
      result:=jsonb_build_object('key',v.key,'value',v.value,'is_secret',v.is_secret,'updated_at',v.updated_at);
    else
      delete from amux.app_environment_variables where environment_id=e.id and key=k;
      if not found then return 'false'; end if;
      result:='true';
    end if;
    update amux.app_environment_runtime set projection=projection||jsonb_build_object('env_updated_at',stamp) where environment_id=e.id;
    update amux.app_environments set desired_config_ref=gen_random_uuid()::text where id=e.id;
    return result;
  end if;
  if p_action='begin' then
    -- The first admission advanced generation. Only a byte-equivalent
    -- canonical JSON request can recover its still-current fence.
    if o.request_key=p_input->>'idempotencyKey' then
      if o.actor_id<>actor or o.begin_hash<>digest then
        raise exception 'operation_key_conflict' using errcode='PT409';
      end if;
      perform amux.assert_environment_fence(a.id,e.id,o.id,e.generation);
      return amux.operation_fence(o);
    end if;
    if p_input->>'expectedRevision' is distinct from s->>'revision' or nullif(p_input->>'idempotencyKey','') is null
      or not coalesce(op_kind in ('deploy','undeploy'),false) then raise exception 'snapshot_stale' using errcode='PT409'; end if;
    if o.id is not null then
      if o.kind<>'deploy' or o.lease_until is null or o.lease_until>clock_timestamp() or o.state='deploying' then
        raise exception 'lifecycle_conflict' using errcode='55000';
      end if;
      update amux.app_environment_deployments set status='cancelled',finished_at=clock_timestamp() where id=o.attempt_id;
      update amux.app_environment_operations set state='cancelled',finished_at=clock_timestamp() where id=o.id;
    end if;
    if op_kind='deploy' then
      if nullif(p_input->>'token','') is null or nullif(p_input->>'revision','') is null or p_input->>'attemptId' is null
        then raise exception 'invalid_deploy' using errcode='PT400'; end if;
      insert into amux.app_environment_deployments(id,environment_id,status,generation,actor_id,idempotency_key,source_ref)
        values((p_input->>'attemptId')::uuid,e.id,'pending',e.generation+1,actor,p_input->>'idempotencyKey',p_input->>'revision');
    elsif e.current_deployment_id is null then raise exception 'not_deployed' using errcode='55000';
    end if;
    update amux.app_environments set generation=generation+1,
      latest_attempt_id=case when op_kind='deploy' then (p_input->>'attemptId')::uuid else latest_attempt_id end where id=e.id;
    insert into amux.app_environment_operations(app_id,environment_id,generation,actor_id,binding_revision,kind,request_key,
      begin_hash,source_sha,token,attempt_id,source_ref,state,lease_until)
      values(a.id,e.id,e.generation+1,actor,e.binding_revision,op_kind,p_input->>'idempotencyKey',digest,p_input->>'gitCommitSha',
        case when op_kind='deploy' then p_input->>'token' end,
        case when op_kind='deploy' then (p_input->>'attemptId')::uuid end,p_input->>'revision',
        case when op_kind='deploy' then 'reserved' else 'pending' end,
        case when op_kind='deploy' then clock_timestamp()+interval '10 minutes' end) returning * into o;
    -- Capture once, inside the authenticated begin transaction. Neither a
    -- retry nor an assert may replace an operation's original edge set.
    if scoped and op_kind='deploy' and amux.app_api_b1_scope_allowed(a.id,e.id,o.kind,o.id) is not true
      then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
    return amux.operation_fence(o);
  end if;
  if p_action in ('replay','finish') and o.id is null then
    select * into o from amux.app_environment_operations where environment_id=e.id and generation=e.generation
      and state='succeeded' and attempt_id=e.current_deployment_id and token=p_input->>'token'
      and request_hash=p_input->>'requestHash' and actor_id=actor
      and binding_revision=e.binding_revision;
    if found and (p_action='replay' or o.result_hash=digest) then
      return to_jsonb(a)||projection_data||jsonb_build_object('environment_code',e.code,'deploy_token',null,'deploy_attempt_id',e.latest_attempt_id);
    end if;
  end if;
  if scoped and p_action='finish' and terminal='failed' and o.id is null then
    select * into o from amux.app_environment_operations
      where app_id=a.id and environment_id=e.id and generation=e.generation
        and attempt_id=e.latest_attempt_id and state='failed' and finished_at is not null
        and result_hash=digest for update;
  end if;
  if o.id is null or o.kind<>'deploy' or o.actor_id<>actor or not coalesce(p_input @> amux.operation_fence(o),false) then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  -- Only the trusted service sends a failed finish after a claim. Unknown
  -- provider outcomes keep the lock. No caller-supplied proof or extra keys.
  if scoped and p_action='finish' and terminal='failed' then
    if (o.generation=e.generation and o.binding_revision=e.binding_revision
      and o.attempt_id=e.latest_attempt_id and o.attempt_id is distinct from e.current_deployment_id
      and p_input=(amux.operation_fence(o)||jsonb_build_object('attempt',o.attempt_id,
        'revision',o.source_ref,'requestHash',o.request_hash,'status','failed'))) is not true then
      raise exception 'stale_environment_operation' using errcode='55000';
    end if;
    if amux.app_api_b1_scope_allowed(a.id,e.id,o.kind,o.id,digest) then
      if o.finished_at is not null then
        return to_jsonb(a)||projection_data||jsonb_build_object('environment_code',e.code,
          'deploy_token',null,'deploy_attempt_id',e.latest_attempt_id);
      end if;
    else
      perform amux.assert_environment_fence(a.id,e.id,o.id,e.generation);
    end if;
  else
    perform amux.assert_environment_fence(a.id,e.id,o.id,e.generation);
  end if;
  if (p_action in ('upload','claim') or (p_action='assert' and p_input ? 'gitCommitSha'))
    and o.source_sha is distinct from p_input->>'gitCommitSha' then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  -- begin_environment_release attaches the trusted pin after begin.
  if scoped and p_action in ('upload','claim') and not (o.snapshot ? 'sourcePin')
    then raise exception 'release_required' using errcode='PT409'; end if;
  if p_action='assert' then return 'true';
  elsif p_action='upload' and o.state='reserved' then
    update amux.app_environment_operations set state='uploading',snapshot=jsonb_strip_nulls(jsonb_build_object(
      'archiveAttemptId',p_input->'archiveAttemptId','useAppCodeDomain',p_input->'useAppCodeDomain')) where id=o.id;
    update amux.app_environment_deployments set status='running' where id=o.attempt_id;
    return 'true';
  elsif p_action='uploaded' and o.state='uploading' and nullif(p_input->>'fc_function_name','') is not null
    and nullif(p_input->>'fc_region','') is not null
    and coalesce(projection_data->>'fc_function_name',p_input->>'fc_function_name')=p_input->>'fc_function_name'
    and coalesce(projection_data->>'fc_region',p_input->>'fc_region')=p_input->>'fc_region' then
    update amux.app_environment_operations set state='awaiting_build',lease_until=clock_timestamp()+interval '1 hour' where id=o.id;
    projection_data:=projection_data||jsonb_build_object('fc_function_name',p_input->'fc_function_name','fc_region',p_input->'fc_region');
    update amux.app_environment_runtime set projection=projection_data where environment_id=e.id;
    return to_jsonb(a)||projection_data||jsonb_build_object('fc_status','awaiting_build','deploy_token',o.token,'deploy_attempt_id',o.attempt_id);
  elsif p_action='building' and o.state in ('awaiting_build','building') then
    update amux.app_environment_operations set state='building' where id=o.id;
    return to_jsonb(a)||projection_data||jsonb_build_object('fc_status','building','deploy_token',o.token,'deploy_attempt_id',o.attempt_id);
  elsif p_action='claim' and o.state in ('awaiting_build','building') and p_input->>'requestHash' ~ '^[0-9a-f]{64}$'
    and p_input->>'revision'=o.source_ref then
    if scoped and (p_input->'b1Enabled') is distinct from 'true'::jsonb then
      raise exception 'b1_evidence_required' using errcode='55000';
    end if;
    stamp:=clock_timestamp();
    update amux.app_environment_operations set state='deploying',lease_until=null,request_hash=p_input->>'requestHash',
      snapshot=snapshot||jsonb_build_object('envDeployedAt',stamp) where id=o.id;
    update amux.app_environment_deployments set config_ref=e.desired_config_ref where id=o.attempt_id;
    return jsonb_build_object('envDeployedAt',stamp,'variables',coalesce((select jsonb_agg(jsonb_build_object(
      'key',key,'value',value,'is_secret',is_secret,'ciphertext',ciphertext)) from amux.app_environment_variables where environment_id=e.id),'[]'::jsonb));
  elsif p_action='cancel' and o.state='reserved' then terminal:='cancelled';
  elsif p_action='rejectUpload' and o.state='uploading' then terminal:='failed';
  elsif p_action='buildFailed' and o.state in ('awaiting_build','building') then terminal:='failed';
  elsif p_action='finish' and o.state='deploying' and p_input->>'requestHash'=o.request_hash
    and p_input->>'revision'=o.source_ref and terminal in ('succeeded','failed') then
    if terminal='succeeded' then
      if not coalesce(d->>'fc_status'='live' and nullif(d->>'fc_endpoint','') is not null
        and (d->>'runtime'='container' or o.snapshot->>'archiveAttemptId'=o.attempt_id::text),false) then
        raise exception 'invalid_deployment' using errcode='55000';
      end if;
      perform amux.bind_environment_result(e.id,e.generation,jsonb_populate_record(a,projection_data),p_input);
      projection_data:=projection_data||jsonb_build_object('fc_status','live','fc_endpoint',d->'fc_endpoint',
        'deployed_revision',coalesce(d->>'deployed_revision',o.source_ref),'git_commit_sha',d->'git_commit_sha',
        'runtime',d->'runtime','start_spec',d->'start_spec','artifact_verification',d->'artifact_verification',
        'deployed_auth_mode',d->'deployed_auth_mode','deployed_type',d->'deployed_type',
        'env_deployed_at',o.snapshot->'envDeployedAt','uses_app_code_domain',d->'uses_app_code_domain');
      update amux.app_environment_runtime set projection=projection_data where environment_id=e.id;
    end if;
  else raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  update amux.app_environment_deployments set status=terminal,finished_at=clock_timestamp(),
    error_code=case when terminal='failed' then p_action end,verified_at=case when terminal='succeeded' then clock_timestamp() end,
    git_sha=d->>'git_commit_sha',artifact_digest=case when o.source_ref like 'sha256:%' then o.source_ref end
    where id=o.attempt_id and environment_id=e.id and generation=e.generation and status in ('pending','running');
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  if terminal='succeeded' then update amux.app_environments set current_deployment_id=o.attempt_id where id=e.id; end if;
  update amux.app_environment_operations set state=terminal,finished_at=clock_timestamp(),result_hash=digest where id=o.id;
  if scoped and terminal='succeeded' then
    perform amux.app_api_b1_record(o.id,p_input);
    -- Origin pinning can advance the binding. Accept an exact retry only
    -- while that committed revision and the serving attempt remain current.
    -- B2 reads the terminal fence directly. The original admission revision
    -- stays in sourcePin and app_api_deploy_scopes, never in a caller input.
    update amux.app_environment_operations set binding_revision=env.binding_revision
      from amux.app_environments env where env.id=e.id and app_environment_operations.id=o.id;
  end if;
  if p_action='cancel' then return 'true'; end if;
  return to_jsonb(a)||projection_data||jsonb_build_object('environment_code',e.code,'deploy_token',null,'deploy_attempt_id',e.latest_attempt_id);
exception when unique_violation then raise exception 'lifecycle_conflict' using errcode='55000';
end $$;

  if md5(pg_get_functiondef(op))<>'7880aecd7635176b8381a60c68bcab7c'
    or md5(pg_get_functiondef(fence))<>'a32635ab00efbddaaa4e963d57137681'
    then raise exception 'b1_definition_mismatch' using errcode='55000'; end if;
end $b1_entrypoints$;
