-- An uninstall owns the same operation fence as a deploy. Its checkpoint
-- never goes through the App-wide queue (which also deletes shared objects).
create table amux.app_secret_retirements (
  secret_id uuid primary key, app_id uuid not null, environment_id uuid not null,
  operation_id uuid not null, kind text not null, credential_revision integer not null,
  suspended_at timestamptz not null, retired_at timestamptz,
  unique(operation_id,kind)
);
alter table amux.app_secret_retirements enable row level security;
revoke all on amux.app_secret_retirements from public,anon,authenticated,service_role;

-- Leave A2's insert and update checks in force. Install the narrower delete
-- guard only once A2 has atomically replaced the legacy writer.
create function amux.guard_uninstall_secret() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='INSERT' then
    if exists(select from amux.app_secret_retirements where secret_id=new.id)
      or exists(select from amux.app_environment_operations where environment_id=new.app_environment_id
        and kind='undeploy' and finished_at is null) then
      raise exception 'invalid_runtime_secret' using errcode='55000';
    end if;
    return new;
  end if;
  if old.app_environment_id is not null and not starts_with(old.kind,'app_api_caller:')
    and exists(select from amux.apps where id=old.app_id)
    and not exists(
      select from amux.app_secret_retirements r join amux.app_environment_operations o on o.id=r.operation_id
      join amux.app_environments e on e.id=o.environment_id and e.generation=o.generation
      where o.kind='undeploy' and o.state='succeeded' and o.finished_at is not null
        and o.app_id=r.app_id and o.environment_id=r.environment_id
        and (r.secret_id,r.app_id,r.environment_id,r.kind,r.credential_revision,r.suspended_at)
          =(old.id,old.app_id,old.app_environment_id,old.kind,old.credential_revision,old.revoked_at)
        and r.retired_at is null and old.kind in ('database_password','action_token','storage_token','cron_signing_key')
    ) then raise exception 'runtime_secret_still_owned' using errcode='55000'; end if;
  return old;
end $$;

create function amux.install_uninstall_guard() returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_secret_mode where enabled) then
    create or replace trigger guard_scoped_secret before insert or update on amux.app_secrets
      for each row execute function amux.guard_scoped_secret();
    create or replace trigger guard_uninstall_secret before insert or delete on amux.app_secrets
      for each row execute function amux.guard_uninstall_secret();
  end if;
end $$;
create function amux.after_secret_cutover() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform amux.install_uninstall_guard();
  return new;
end $$;
create trigger install_uninstall_guard after update of enabled on amux.app_secret_mode
  for each row when (new.enabled and not old.enabled) execute function amux.after_secret_cutover();
select amux.install_uninstall_guard();

create function amux.checkpoint_uninstall() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare r jsonb; status text; view_data jsonb;
begin
  if tg_op='INSERT' then
    r:=amux.read_app_environment_resources(new.app_id,new.environment_id);
    if r->>'currentDeploymentId' is null or not exists(select from amux.app_environment_bindings
        where environment_id=new.environment_id and purpose='trigger' and is_exclusive and external_id is not null)
      or not exists(select from amux.app_environment_bindings
        where environment_id=new.environment_id and purpose='function' and is_exclusive)
      or exists(select from amux.app_environment_bindings where environment_id=new.environment_id
        and purpose in ('function','trigger','endpoint','function_address','role','schema','database') and not is_exclusive)
      or exists(select from amux.app_api_direct_routes where target_app_id=new.app_id)
      then raise exception 'unverified_uninstall' using errcode='55000'; end if;
    new.snapshot:=jsonb_build_object('resources',r,'steps','{}'::jsonb,
      'endpoint',(amux.runtime_app(new.app_id,new.environment_id)).fc_endpoint);
    update amux.app_cron_jobs set enabled=false,next_run_at=null where environment_id=new.environment_id;
    -- The UPDATE locks the exact old rows. A pre-existing revocation never
    -- gets a retirement receipt and continues occupying its scoped key.
    with suspended as (
      update amux.app_secrets set revoked_at=clock_timestamp()
      where app_id=new.app_id and app_environment_id=new.environment_id and revoked_at is null
        and kind in ('action_token','storage_token','database_password','cron_signing_key')
      returning *
    )
    insert into amux.app_secret_retirements(secret_id,app_id,environment_id,operation_id,kind,credential_revision,suspended_at)
      select id,app_id,app_environment_id,new.id,kind,credential_revision,revoked_at from suspended;
  end if;
  status:=case when new.state='succeeded' then 'succeeded' when new.snapshot ? 'failure' then 'failed'
    when new.snapshot ? 'owner' then 'running' else 'pending' end;
  view_data:=jsonb_build_object('id',new.id,'appId',new.app_id,'startedAt',new.started_at,'updatedAt',clock_timestamp(),
    'status',status,'steps',new.snapshot->'steps','error',new.snapshot->'failure');
  update amux.app_environment_runtime set projection=projection||jsonb_build_object('undeploy_operation',view_data,
    'fc_status',case status when 'succeeded' then 'uninstalled' when 'failed' then 'uninstall_failed' else 'uninstalling' end)
    ||case when status='succeeded' then '{"fc_endpoint":null,"env_deployed_at":null,"deployed_type":null}'::jsonb else '{}'::jsonb end
    where environment_id=new.environment_id;
  return new;
end $$;
create trigger checkpoint_uninstall before insert or update on amux.app_environment_operations
  for each row when (new.kind='undeploy') execute function amux.checkpoint_uninstall();

-- Recovery scheduling must not expire or extend the deployment fence.
alter table amux.app_environment_operations add column activation_retry_at timestamptz;

create function amux.environment_uninstall(p_action text,p_input jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_environment_operations; s jsonb; lease jsonb; step text:=p_input->>'step';
  owner uuid; required text[]:=array['httpTrigger','originDomain','aliases','versions','function'];
  next_step text; affected int; expiry timestamptz; restore_id uuid; credential amux.app_secrets;
begin
  if p_action='list' then
    -- Reserve activation retries before dispatch. Even if the worker dies
    -- or the authorization check fails, the next batch can make progress.
    with candidates as materialized (
      select q.id,q.kind,coalesce(q.activation_retry_at,q.lease_until,q.started_at) as due_at,
        case when q.kind='deploy' then (amux.operation_fence(q)-'token')||'{"activation":true}'::jsonb
          else amux.operation_fence(q) end f
      from amux.app_environment_operations q
      where (q.kind='undeploy' or q.snapshot ? 'activation') and q.finished_at is null and not q.snapshot ? 'inFlight'
        and (q.lease_until is null or q.lease_until<=clock_timestamp())
        and (q.activation_retry_at is null or q.activation_retry_at<=clock_timestamp())
        and p_input->'apps' ? q.app_id::text
      order by due_at,q.id limit 4 for update skip locked
    ), reserved as (
      update amux.app_environment_operations q set activation_retry_at=clock_timestamp()+interval '1 minute'
        from candidates c where c.id=q.id and c.kind='deploy'
    )
    select coalesce(jsonb_agg(f order by due_at,id),'[]'::jsonb) into s from candidates;
    return s;
  end if;
  if p_action='restore' then
    o:=amux.lock_runtime_deploy((p_input->>'operationId')::uuid,(p_input->>'generation')::bigint);
    if o.state<>'deploying' or p_input is distinct from amux.operation_fence(o)
      or exists(select from amux.app_secrets where app_environment_id=o.environment_id and revoked_at is not null)
      then raise exception 'stale_environment_operation' using errcode='55000'; end if;
    select q.id into restore_id from amux.app_environment_operations q join amux.app_environments e on e.id=q.environment_id
      where q.environment_id=o.environment_id and q.kind='undeploy' and q.state='succeeded'
        and e.current_deployment_id is null and q.snapshot->'steps'->'database'->>'status'='succeeded'
      order by q.generation desc limit 1;
    if not found or o.snapshot ? 'activation' then raise exception 'stale_environment_operation' using errcode='55000'; end if;
    update amux.app_environment_operations set snapshot=snapshot||jsonb_build_object('restore',restore_id) where id=o.id;
    return to_jsonb(restore_id);
  elsif p_action in ('activate','activated') then
    o:=amux.lock_runtime_deploy((p_input->>'operationId')::uuid,(p_input->>'generation')::bigint);
    if p_input is distinct from ((amux.operation_fence(o)-'token')||'{"activation":true}'::jsonb)
      or o.state<>'deploying' or not o.snapshot ? 'activation' or not o.snapshot ? 'restore'
      or exists(select from amux.app_environment_gateways where app_id=o.app_id)
      or exists(select from amux.app_secrets where app_environment_id=o.environment_id and revoked_at is not null)
      or not exists(select from amux.app_environment_deployments where environment_id=o.environment_id
        and verified_id=o.attempt_id and generation=o.generation)
      or not exists(select from amux.app_environments where id=o.environment_id and current_deployment_id is null)
      then raise exception 'stale_environment_operation' using errcode='55000'; end if;
    select * into credential from amux.app_secrets where app_id=o.app_id and app_environment_id=o.environment_id
      and kind='database_password' and encryption_version=2 and revoked_at is null and credential_revision=1 for share;
    if not found then raise exception 'invalid_runtime_secret' using errcode='55000'; end if;
    if p_action='activate' then
      return jsonb_build_object('resources',amux.read_app_environment_resources(o.app_id,o.environment_id),
        'restore',o.snapshot->'restore','credential',to_jsonb(credential));
    end if;
    update amux.app_environment_runtime set projection=projection||jsonb_build_object('fc_status','live',
      'fc_endpoint',o.snapshot->'activation') where environment_id=o.environment_id;
    update amux.app_environments set current_deployment_id=o.attempt_id where id=o.environment_id;
    update amux.app_environment_operations set snapshot=snapshot-'activation',state='succeeded',finished_at=clock_timestamp(),activation_retry_at=null
      where id=o.id;
    return 'true';
  end if;
  perform from amux.apps where id=(p_input->>'appId')::uuid and multi_environment_enabled_at is not null for update;
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  select * into o from amux.app_environment_operations where id=(p_input->>'operationId')::uuid
    and kind='undeploy' and finished_at is null for update;
  if not found or not (p_input @> amux.operation_fence(o)) or exists(select from amux.app_environment_gateways where app_id=o.app_id)
    or exists(select from amux.app_api_direct_routes where target_app_id=o.app_id)
    then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  s:=o.snapshot;
  expiry:=clock_timestamp()+interval '2 minutes';
  if p_action='claim' then
    if s ? 'inFlight' or o.lease_until>clock_timestamp() then return null; end if;
    owner:=gen_random_uuid();
    s:=(s-'failure')||jsonb_build_object('owner',owner);
    update amux.app_environment_operations set snapshot=s,lease_until=expiry where id=o.id;
  else
    owner:=(s->>'owner')::uuid;
    if owner is null or owner::text is distinct from p_input->>'owner' then
      raise exception 'stale_environment_operation' using errcode='55000'; end if;
  end if;
  perform amux.assert_environment_fence(o.app_id,o.environment_id,o.id,o.generation);
  perform from amux.app_environment_bindings where environment_id=o.environment_id for update;
  if s->'resources' is distinct from amux.read_app_environment_resources(o.app_id,o.environment_id)
    then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  if p_action='claim' then
    lease:=amux.operation_fence(o)||jsonb_build_object('owner',owner);
    return jsonb_build_object('lease',lease,'resources',s->'resources','steps',s->'steps','endpoint',s->'endpoint');
  end if;
  if exists(select from amux.app_environment_bindings where environment_id=o.environment_id and purpose in ('role','database','schema'))
    then required:=array_prepend('database',required); end if;
  select k into next_step from unnest(required) k where s->'steps'->k->>'status' is distinct from 'succeeded' limit 1;
  if p_action='finish' and next_step is null and not s ? 'inFlight' then
    update amux.app_environment_operations set state='succeeded',finished_at=clock_timestamp(),lease_until=null,
      snapshot=s-'owner' where id=o.id;
    delete from amux.app_secrets secret using amux.app_secret_retirements r
      where r.operation_id=o.id and r.secret_id=secret.id and r.retired_at is null;
    get diagnostics affected=row_count;
    if affected<>(select count(*) from amux.app_secret_retirements where operation_id=o.id)
      or exists(select from amux.app_secrets where app_environment_id=o.environment_id and revoked_at is null)
      then raise exception 'invalid_runtime_secret' using errcode='55000'; end if;
    update amux.app_secret_retirements set retired_at=clock_timestamp() where operation_id=o.id;
    update amux.app_cron_jobs set enabled=false,next_run_at=null where environment_id=o.environment_id;
    update amux.app_environments set current_deployment_id=null where id=o.environment_id;
    delete from amux.app_environment_bindings where environment_id=o.environment_id and purpose in ('trigger','endpoint','function');
    return 'true';
  elsif p_action='yield' and not s ? 'inFlight' then
    expiry:=null;
    s:=s-'owner';
  elsif next_step is null or step is distinct from next_step then
    raise exception 'stale_environment_operation' using errcode='55000';
  elsif p_action='start' and not s ? 'inFlight' then
    s:=s||jsonb_build_object('inFlight',step);
  elsif s->>'inFlight'=step and p_action='complete' then
    s:=jsonb_set(s-'inFlight',array['steps',step],'{"status":"succeeded"}');
  elsif s->>'inFlight'=step and p_action in ('failed','unknown') then
    s:=jsonb_set(s-'owner',array['steps',step],'{"status":"failed"}')||
      jsonb_build_object('failure',case p_action when 'unknown' then 'provider_outcome_unknown' else 'cleanup_failed' end);
    if p_action='failed' then
      s:=s-'inFlight';
      expiry:=clock_timestamp()+interval '1 minute';
    else expiry:=null; end if;
  else raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  update amux.app_environment_operations set snapshot=s,lease_until=expiry where id=o.id;
  return 'true';
end $$;

revoke all on function amux.guard_uninstall_secret(),amux.install_uninstall_guard(),amux.after_secret_cutover(),
  amux.checkpoint_uninstall(),amux.environment_uninstall(text,jsonb) from public,anon,authenticated,service_role;
grant execute on function amux.environment_uninstall(text,jsonb) to service_role;

-- Both origin modes read the provider's HTTP trigger after deployment. A
-- same-name replacement never silently overwrites the pinned identity.
alter function amux.bind_environment_result(uuid,bigint,amux.apps,jsonb) rename to bind_environment_function_result;
create function amux.bind_environment_result(env uuid,p_generation bigint,a amux.apps,p_result jsonb)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare proof jsonb:=p_result->'functionBinding'; tid text:=proof->>'triggerId';
begin
  perform amux.bind_environment_function_result(env,p_generation,a,p_result);
  if tid is null or tid !~ '^[A-Za-z0-9_-]{1,128}$'
    or exists(select from amux.app_environment_bindings where environment_id=env and purpose='trigger'
      and (not is_exclusive or (external_id,account_id,region,infra_profile,resource_locator,subpath)
        is distinct from (tid,proof->>'account',a.fc_region,a.infra_profile,'trigger:'||tid,''::text)))
    then raise exception 'conflicting_trigger_binding' using errcode='55000'; end if;
  insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
    infra_profile,manager,external_id,generation)
    values(env,'trigger',proof->>'account',a.fc_region,'trigger:'||tid,a.infra_profile,'platform',tid,p_generation)
    on conflict(environment_id,purpose,account_id,region,resource_locator,subpath) do nothing;
end $$;

-- A successful FC receipt is durable before LOGIN. Leave the same operation
-- in charge until the login ACK. No interval exists where a late activator
-- can race a new uninstall or the whole-app drain.
create function amux.await_environment_login() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare endpoint text;
begin
  select projection->>'fc_endpoint' into strict endpoint from amux.app_environment_runtime where environment_id=new.environment_id;
  if nullif(endpoint,'') is null then raise exception 'unverified_activation' using errcode='55000'; end if;
  new.snapshot:=new.snapshot||jsonb_build_object('activation',endpoint);
  new.finished_at:=null;
  new.state:='deploying';
  update amux.app_environment_bindings set evidence=coalesce(evidence,'{}')||jsonb_build_object('readerRevision',new.id)
    where environment_id=new.environment_id and purpose='role';
  update amux.app_environment_runtime set projection=projection||'{"fc_status":"deploying","fc_endpoint":null}'::jsonb
    where environment_id=new.environment_id;
  update amux.app_environments set current_deployment_id=null where id=new.environment_id;
  return new;
end $$;
create trigger await_environment_login before update of state on amux.app_environment_operations
  for each row when (new.kind='deploy' and new.state='succeeded' and old.snapshot ? 'restore' and not old.snapshot ? 'activation')
  execute function amux.await_environment_login();
revoke all on function amux.bind_environment_result(uuid,bigint,amux.apps,jsonb),amux.await_environment_login()
  from public,anon,authenticated,service_role;
