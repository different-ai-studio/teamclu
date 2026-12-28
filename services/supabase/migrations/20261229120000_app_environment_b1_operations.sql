-- A1 workers still use app_lifecycle_exclusive. Keep their queue and its
-- audit intact. B1 never creates a row visible to the app-wide worker.
create table amux.app_environment_runtime (
  environment_id uuid primary key references amux.app_environments(id) on delete cascade,
  projection jsonb not null check(jsonb_typeof(projection)='object')
);
create table amux.app_environment_variables (
  like amux.app_env_vars including defaults including constraints,
  environment_id uuid not null,
  primary key(environment_id,key),
  foreign key(app_id,environment_id) references amux.app_environments(app_id,id) on delete cascade
);
create table amux.app_environment_operations (
  id uuid primary key default gen_random_uuid(),
  app_id uuid not null, environment_id uuid not null, generation bigint not null,
  kind text not null check(kind in ('deploy','undeploy')),
  actor_id uuid not null, binding_revision bigint not null,
  attempt_id uuid, token text, request_key text not null, begin_hash text not null, source_ref text, source_sha text,
  state text not null check(state in ('reserved','uploading','awaiting_build','building','deploying','pending','succeeded','failed','cancelled')),
  snapshot jsonb not null default '{}', request_hash text, result_hash text,
  started_at timestamptz not null default clock_timestamp(), lease_until timestamptz, finished_at timestamptz,
  foreign key(app_id,environment_id) references amux.app_environments(app_id,id) on delete cascade,
  foreign key(environment_id,attempt_id) references amux.app_environment_deployments(environment_id,id),
  unique(environment_id,request_key),unique(app_id,token),
  check((kind='deploy')=(attempt_id is not null and token is not null))
);
create unique index environment_operation_owner on amux.app_environment_operations(environment_id) where finished_at is null;
create index environment_operation_drain on amux.app_environment_operations(app_id) where finished_at is null;
create table amux.app_environment_drains (
  app_id uuid primary key references amux.apps(id) on delete cascade,
  operation_id uuid not null, started_at timestamptz not null default clock_timestamp()
);
alter table amux.app_environment_runtime enable row level security;
alter table amux.app_environment_variables enable row level security;
alter table amux.app_environment_operations enable row level security;
alter table amux.app_environment_drains enable row level security;
revoke all on amux.app_environment_runtime,amux.app_environment_variables,amux.app_environment_operations,
  amux.app_environment_drains from public,anon,authenticated,service_role;
grant select on amux.app_environment_runtime,amux.app_environment_operations,amux.app_environment_drains to service_role;

-- A sticky transition copies the fixed initial projection once. Secondary
-- environments never inherit an endpoint, attempt, credential or variable.
create function amux.initialize_environment_runtime() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare a amux.apps; initial_id uuid;
begin
  select * into a from amux.apps where id=new.app_id for no key update nowait;
  if a.multi_environment_enabled_at is null then return new; end if;
  if exists(select from amux.app_lifecycle_operations where app_id=a.id and status<>'succeeded') then
    raise exception 'environment_busy' using errcode='PT409';
  end if;
  initial_id:=amux.initial_app_environment(a.id);
  if initial_id is not null then
    insert into amux.app_environment_runtime(environment_id,projection)
      select initial_id,jsonb_object_agg(key,value) from jsonb_each(to_jsonb(a))
      where key in ('fc_function_name','fc_region','fc_endpoint','fc_status','deployed_revision','git_commit_sha',
        'runtime','start_spec','artifact_verification','deployed_auth_mode','deployed_type','env_deployed_at',
        'env_updated_at','uses_app_code_domain','undeploy_operation','function_naming_mode','custom_domain','oauth_client_id')
      on conflict do nothing;
    if found then
      insert into amux.app_environment_variables(app_id,environment_id,key,is_secret,value,ciphertext,updated_by_user_id,updated_at)
        select app_id,initial_id,key,is_secret,value,ciphertext,updated_by_user_id,updated_at
        from amux.app_env_vars where app_id=a.id for share nowait;
    end if;
  end if;
  insert into amux.app_environment_runtime values(new.id,
    '{"fc_function_name":null,"fc_region":null,"fc_endpoint":null,"fc_status":"not_deployed","deployed_revision":null,
      "git_commit_sha":null,"runtime":null,"start_spec":null,"artifact_verification":null,"deployed_auth_mode":null,
      "deployed_type":null,"env_deployed_at":null,"env_updated_at":null,"uses_app_code_domain":false,
      "undeploy_operation":null,"function_naming_mode":"environment_code","custom_domain":null,"oauth_client_id":null}')
    on conflict do nothing;
  return new;
end $$;
create trigger seed_environment_runtime after insert on amux.app_environments
  for each row execute function amux.initialize_environment_runtime();

-- Claim the barrier before checking for old writers. A false result means
-- retry with the SAME owner after outstanding work finishes, never steal.
create function amux.drain_environment_operations(p_app uuid,p_op uuid,p_release boolean default false)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform from amux.apps where id=p_app and multi_environment_enabled_at is not null for update;
  if not found or p_op is null then raise exception 'invalid_app' using errcode='PT404'; end if;
  if p_release then
    delete from amux.app_environment_drains where app_id=p_app and operation_id=p_op;
    return found;
  end if;
  insert into amux.app_environment_drains(app_id,operation_id) values(p_app,p_op) on conflict do nothing;
  if not exists(select from amux.app_environment_drains where app_id=p_app and operation_id=p_op) then
    raise exception 'lifecycle_conflict' using errcode='55000';
  end if;
  -- A barrier disables begin, so it must also reclaim abandoned, pre-FC
  -- leases. Never expire a provider write with an unknown outcome.
  perform from amux.app_environments where app_id=p_app order by id for no key update;
  with expired as (
    update amux.app_environment_operations set finished_at=clock_timestamp(),state='cancelled'
      where app_id=p_app and kind='deploy' and state in ('reserved','uploading','awaiting_build','building')
        and finished_at is null and lease_until<=clock_timestamp()
      returning environment_id,attempt_id,generation
  )
  update amux.app_environment_deployments d set status='cancelled',finished_at=clock_timestamp()
    from expired x where d.environment_id=x.environment_id and d.id=x.attempt_id and d.generation=x.generation
      and d.status in ('pending','running');
  return not exists(select from amux.app_environment_operations where app_id=p_app and finished_at is null)
    and not exists(select from amux.app_lifecycle_operations where app_id=p_app and status<>'succeeded')
    and not exists(select from amux.app_environment_registrations where app_id=p_app
      and (state='sending' or (state='pending' and pending_until>clock_timestamp())));
end $$;

create function amux.guard_environment_writer() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare aid uuid:=new.app_id;
begin
  perform from amux.apps where id=aid and multi_environment_enabled_at is not null for no key update nowait;
  if not found then return new; end if;
  if tg_table_name='app_environment_registrations' then
    if exists(select from amux.app_environment_drains where app_id=aid) then
      raise exception 'environment_busy' using errcode='PT409';
    end if;
  elsif tg_table_name='app_lifecycle_operations' then
    if exists(select from amux.app_environment_operations where app_id=aid and finished_at is null)
      or exists(select from amux.app_environment_drains where app_id=aid)
      or new.kind='deploy' then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
  elsif exists(select from amux.app_environment_drains where app_id=aid)
    or exists(select from amux.app_environment_operations where environment_id=new.id and finished_at is null) then
    raise exception 'environment_busy' using errcode='PT409';
  end if;
  return new;
end $$;
create trigger b1_legacy_writer before insert on amux.app_lifecycle_operations
  for each row execute function amux.guard_environment_writer();
create trigger b1_registration_writer before insert on amux.app_environment_registrations
  for each row execute function amux.guard_environment_writer();
create trigger b1_branch_writer before update of branch on amux.app_environments
  for each row when (new.branch is distinct from old.branch) execute function amux.guard_environment_writer();

create function amux.operation_fence(o amux.app_environment_operations) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select jsonb_build_object('appId',o.app_id,'environmentId',o.environment_id,'operationId',o.id,
    'generation',o.generation::text,'attemptId',o.attempt_id,'token',o.token)
$$;

-- Dispatch existing resource checks without changing A1 behavior.
alter function amux.assert_environment_fence(uuid,uuid,uuid,bigint) rename to assert_initial_environment_fence;
revoke all on function amux.assert_initial_environment_fence(uuid,uuid,uuid,bigint) from public,anon,authenticated,service_role;
create function amux.assert_environment_fence(p_app uuid,p_environment uuid,p_op uuid,p_generation bigint)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_environment_operations; s jsonb;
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
    or s->>'generation' is distinct from o.generation::text or s->>'bindingRevision' is distinct from o.binding_revision::text
    or s->>'effectiveRole' is distinct from 'admin' or s->>'lifecycle'<>'active' or (s->>'frozen')::boolean
    or (s->>'protected')::boolean
    or exists(select from amux.environment_gateway_dependencies where app_id=p_app)
    or (o.kind='deploy' and not exists(select from amux.app_environments where id=p_environment and latest_attempt_id=o.attempt_id))
    then raise exception 'stale_environment_operation' using errcode='55000'; end if;
end $$;
create or replace function amux.pin_environment_function_name() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare fname text;
begin
  select case when a.multi_environment_enabled_at is null then a.fc_function_name else r.projection->>'fc_function_name' end into fname from amux.apps a join amux.app_environments e on e.app_id=a.id
    left join amux.app_environment_runtime r on r.environment_id=e.id where e.id=new.environment_id;
  if tg_op='UPDATE' and old.evidence->>'functionName' is not null and
     old.evidence->>'functionName' is distinct from fname then
    raise exception 'conflicting_function_binding' using errcode='55000';
  end if;
  if fname is not null then
    new.evidence:=coalesce(new.evidence,'{}'::jsonb)||jsonb_build_object('functionName',fname);
  end if;
  return new;
end $$;

-- Validate the provider proof in the publishing transaction. Keep A1's
-- address, function ID, profile and log ownership invariants.
create function amux.bind_environment_result(env uuid,p_generation bigint,a amux.apps,p_result jsonb)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare proof jsonb:=p_result->'functionBinding'; bound amux.app_environment_bindings;
begin
  if proof is null and p_result->>'status'='succeeded' then
    raise exception 'invalid_function_binding' using errcode='55000';
  end if;
  if proof is not null then

    if not coalesce(p_result->>'status'='succeeded' and proof->>'name'=a.fc_function_name
        and proof->>'id' ~ '^[A-Za-z0-9_-]{1,128}$' and proof->>'account' ~ '^[0-9]+$'
        and proof->>'region'=a.fc_region and proof->>'profile' is not distinct from a.infra_profile,false) then
      raise exception 'invalid_function_binding' using errcode='55000';
    end if;
    if not exists (select from amux.app_environment_bindings where environment_id=env and purpose='function_address'
        and account_id=proof->>'account' and region=a.fc_region and external_id=a.fc_function_name
        and infra_profile is not distinct from a.infra_profile and is_exclusive)
      then raise exception 'conflicting_function_binding' using errcode='55000'; end if;
    if exists (select from amux.app_environment_bindings where environment_id=env and purpose='log'
        and external_id is distinct from proof->>'log') then
      raise exception 'conflicting_log_binding' using errcode='55000';
    end if;
    if proof->>'log' is not null then
      if proof->>'log' !~ '^[A-Za-z0-9_-]+/[A-Za-z0-9_-]+$' or exists (
        select from amux.app_environment_bindings where environment_id=env and purpose='log'
          and (external_id is distinct from proof->>'log' or subpath<>a.fc_function_name)) then
        raise exception 'conflicting_log_binding' using errcode='55000';
      end if;
      insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
        subpath,infra_profile,manager,external_id,generation)
      values(env,'log',proof->>'account',a.fc_region,'log:'||(proof->>'log'),a.fc_function_name,
        a.infra_profile,'platform',proof->>'log',p_generation)
      on conflict (environment_id,purpose,account_id,region,resource_locator,subpath) do nothing;
    end if;
    select * into bound from amux.app_environment_bindings where environment_id=env and purpose='function' for update;
    if not found then
      insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
        infra_profile,manager,external_id,generation)
      values(env,'function',proof->>'account',a.fc_region,'function:'||(proof->>'id'),a.infra_profile,
        'platform',proof->>'id',p_generation);
    elsif row(bound.external_id,bound.account_id,bound.region,bound.infra_profile,bound.evidence->>'functionName')
       is distinct from row(proof->>'id',proof->>'account',a.fc_region,a.infra_profile,a.fc_function_name) then
      raise exception 'conflicting_function_binding' using errcode='55000';
    end if;
  end if;
end $$;

create function amux.environment_operation(p_user uuid,p_app uuid,p_environment uuid,p_action text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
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
    or exists(select from amux.app_environment_gateways where app_id=p_app)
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
    return amux.operation_fence(o);
  end if;
  if p_action in ('replay','finish') and o.id is null then
    select * into o from amux.app_environment_operations where environment_id=e.id and generation=e.generation
      and state='succeeded' and attempt_id=e.current_deployment_id and token=p_input->>'token'
      and request_hash=p_input->>'requestHash' and actor_id=actor and binding_revision=e.binding_revision;
    if found and (p_action='replay' or o.result_hash=digest) then
      return to_jsonb(a)||projection_data||jsonb_build_object('environment_code',e.code,'deploy_token',null,'deploy_attempt_id',e.latest_attempt_id);
    end if;
  end if;
  if o.id is null or o.kind<>'deploy' or o.actor_id<>actor or not coalesce(p_input @> amux.operation_fence(o),false) then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  perform amux.assert_environment_fence(a.id,e.id,o.id,e.generation);
  if (p_action in ('upload','claim') or (p_action='assert' and p_input ? 'gitCommitSha'))
    and o.source_sha is distinct from p_input->>'gitCommitSha' then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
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
  if p_action='cancel' then return 'true'; end if;
  return to_jsonb(a)||projection_data||jsonb_build_object('environment_code',e.code,'deploy_token',null,'deploy_attempt_id',e.latest_attempt_id);
exception when unique_violation then raise exception 'lifecycle_conflict' using errcode='55000';
end $$;

revoke all on function amux.initialize_environment_runtime(),amux.guard_environment_writer(),
  amux.operation_fence(amux.app_environment_operations),amux.bind_environment_result(uuid,bigint,amux.apps,jsonb)
  from public,anon,authenticated,service_role;
revoke all on function amux.environment_operation(uuid,uuid,uuid,text,jsonb),
  amux.drain_environment_operations(uuid,uuid,boolean),amux.assert_environment_fence(uuid,uuid,uuid,bigint)
  from public,anon,authenticated;
grant execute on function amux.environment_operation(uuid,uuid,uuid,text,jsonb),
  amux.drain_environment_operations(uuid,uuid,boolean),amux.assert_environment_fence(uuid,uuid,uuid,bigint)
  to service_role;

-- No app-only variable upsert can slip past activation. The original rows
-- remain immutable A1 evidence, hidden from caller reads after the switch.
create policy variable_scope on amux.app_env_vars as restrictive for all to authenticated
  using (exists(select from amux.apps a where a.id=app_id and a.multi_environment_enabled_at is null));
create function amux.guard_initial_variables() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform from amux.apps where id in (old.app_id,new.app_id) order by id for no key update nowait;
  if exists(select from amux.apps where id in (old.app_id,new.app_id) and multi_environment_enabled_at is not null) then
    raise exception 'retired_variable_writer' using errcode='PT409';
  end if;
  return coalesce(new,old);
end $$;
create trigger variable_scope before insert or update or delete on amux.app_env_vars
  for each row execute function amux.guard_initial_variables();
revoke all on function amux.guard_initial_variables() from public,anon,authenticated,service_role;

alter function amux.begin_app_lifecycle(uuid,text,text,text) rename to begin_initial_app_lifecycle;
revoke all on function amux.begin_initial_app_lifecycle(uuid,text,text,text) from public,anon,authenticated,service_role;
create function amux.begin_app_lifecycle(p_app_id uuid,p_kind text,p_token text default null,p_origin_domain text default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare enabled_at timestamptz;
begin
  select multi_environment_enabled_at into enabled_at from amux.apps where id=p_app_id for update;
  if enabled_at is not null then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
  return amux.begin_initial_app_lifecycle(p_app_id,p_kind,p_token,p_origin_domain);
end $$;
revoke all on function amux.begin_app_lifecycle(uuid,text,text,text) from public,anon,authenticated;
grant execute on function amux.begin_app_lifecycle(uuid,text,text,text) to service_role;
