-- New writes may never shadow platform variables. Existing bad A1 rows
-- must be removable, so leave the legacy table unchanged.
alter table amux.app_environment_variables add constraint environment_variable_name
  check(key ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$' and not starts_with(key,'TEAMCLU_')
    and key not in ('PORT','NODE_ENV','DATABASE_URL','APP_PUBLIC_URL','API_BASE','SUPABASE_URL','SUPABASE_ANON_KEY'));

-- Resolve only the requested environment, without consulting either default.
-- After the sticky transition the app row no longer describes the live FC.
create function amux.runtime_app(p_app uuid,p_environment uuid) returns amux.apps
language sql stable security definer set search_path=pg_catalog as $$
  select case when a.multi_environment_enabled_at is null then a else jsonb_populate_record(a,r.projection) end
  from amux.apps a join amux.app_environment_migrations m on m.app_id=a.id and m.phase='active'
    join amux.app_environments e on e.app_id=a.id and e.id=p_environment and e.lifecycle='active'
    left join amux.app_environment_runtime r on r.environment_id=e.id
  where a.id=p_app and case when a.multi_environment_enabled_at is null then e.id=m.initial_environment_id
    else r.environment_id is not null and (e.id=m.initial_environment_id or
      (r.projection->>'function_naming_mode'='environment_code'
       and coalesce(r.projection->>'fc_function_name',e.code)=e.code)) end
$$;

create or replace function amux.read_app_environment_resources(p_app uuid,p_environment uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select jsonb_build_object('app',jsonb_build_object(
      'id',a.id,'org_id',a.org_id,'slug',a.slug,'app_code',a.app_code,'infra_profile',a.infra_profile,
      'function_naming_mode',a.function_naming_mode,'fc_function_name',a.fc_function_name,
      'fc_region',a.fc_region,'oss_bucket',a.oss_bucket),
    'initial',e.id=m.initial_environment_id,'environmentId',e.id,'code',e.code,'generation',
        case when a.multi_environment_enabled_at is null then to_jsonb(e.generation) else to_jsonb(e.generation::text) end,
        'currentDeploymentId',e.current_deployment_id,
    'bindings',coalesce((select jsonb_agg(jsonb_build_object(
      'purpose',b.purpose,'is_exclusive',b.is_exclusive,'external_id',b.external_id,'resource_locator',b.resource_locator,
      'account_id',b.account_id,'region',b.region,'infra_profile',b.infra_profile,'subpath',b.subpath,
      'generation',
        case when a.multi_environment_enabled_at is null then to_jsonb(b.generation) else to_jsonb(b.generation::text) end,
        'evidence',b.evidence,'manager',b.manager) order by b.id)
      from amux.app_environment_bindings b where b.environment_id=e.id),'[]'::jsonb))
  from amux.runtime_app(p_app,p_environment) a join amux.app_environment_migrations m on m.app_id=a.id
    join amux.app_environments e on e.app_id=a.id
  where a.id=p_app and e.id=p_environment and m.phase='active' and e.lifecycle='active'
$$;

-- Lock in the same order as environment_operation. Re-read state after
-- waiting for the operation lock, including the attempt and lease.
create function amux.lock_runtime_deploy(p_op uuid,p_generation bigint) returns amux.app_environment_operations
language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_environment_operations;
begin
  select * into o from amux.app_environment_operations where id=p_op and kind='deploy';
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  perform amux.assert_environment_fence(o.app_id,o.environment_id,p_op,p_generation);
  select * into strict o from amux.app_environment_operations where id=p_op;
  if not exists(select from amux.app_secret_mode where singleton and enabled for share)
    or not exists(select from amux.apps where id=o.app_id and multi_environment_enabled_at is not null)
    then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  return o;
end $$;

create function amux.read_environment_deploy_target(p_fence jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_environment_operations;
begin
  o:=amux.lock_runtime_deploy((p_fence->>'operationId')::uuid,(p_fence->>'generation')::bigint);
  if p_fence is distinct from amux.operation_fence(o) then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  return amux.read_app_environment_resources(o.app_id,o.environment_id);
end $$;

-- Atomic ensure under the active claim. The worker seals a candidate using
-- its own fresh ID. On retry it must authenticate the stored winner instead.
create function amux.environment_runtime_secret(p_fence jsonb,p_kind text,p_candidate jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_environment_operations; s amux.app_secrets;
begin
  o:=amux.lock_runtime_deploy((p_fence->>'operationId')::uuid,(p_fence->>'generation')::bigint);
  if p_fence is distinct from amux.operation_fence(o) or o.state<>'deploying'
    or p_kind is null or p_kind not in ('database_password','storage_token','action_token','cron_signing_key')
    then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  if p_candidate is not null then
    insert into amux.app_secrets(id,app_id,app_environment_id,kind,ciphertext,encryption_version)
      values((p_candidate->>'id')::uuid,o.app_id,o.environment_id,p_kind,p_candidate->>'ciphertext',2)
      on conflict do nothing;
  end if;
  select * into s from amux.app_secrets where app_id=o.app_id and app_environment_id=o.environment_id
    and kind=p_kind for share;
  if not found and p_candidate is null then return null; end if;
  if not found or s.revoked_at is not null or s.credential_revision<>1 or
    (s.encryption_version=1 and s.app_environment_id is distinct from amux.initial_app_environment(o.app_id)) then
    raise exception 'invalid_runtime_secret' using errcode='55000';
  end if;
  return to_jsonb(s);
end $$;

alter function amux.reserve_environment_function(uuid,bigint,text,text,text,text) rename to reserve_initial_function;
alter function amux.reserve_environment_database(uuid,bigint,jsonb) rename to reserve_initial_database;
revoke all on function amux.reserve_initial_function(uuid,bigint,text,text,text,text),
  amux.reserve_initial_database(uuid,bigint,jsonb),amux.runtime_app(uuid,uuid),
  amux.lock_runtime_deploy(uuid,bigint) from public,anon,authenticated,service_role;

create function amux.reserve_environment_function(p_op uuid,p_generation bigint,p_account text,p_region text,p_name text,p_profile text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_environment_operations; a amux.apps;
begin
  if not exists(select from amux.app_environment_operations where id=p_op) then
    perform amux.reserve_initial_function(p_op,p_generation,p_account,p_region,p_name,p_profile);
    return;
  end if;
  o:=amux.lock_runtime_deploy(p_op,p_generation);
  a:=amux.runtime_app(o.app_id,o.environment_id);
  if o.state not in ('awaiting_build','building') or a.id is null or
    (a.fc_function_name,a.fc_region,a.infra_profile) is distinct from (p_name,p_region,p_profile)
    or (a.function_naming_mode='app_code' and a.app_code<>p_name)
    or (a.function_naming_mode='environment_code' and not exists(
      select from amux.app_environments where id=o.environment_id and code=p_name)) then
    raise exception 'conflicting_function_binding' using errcode='55000';
  end if;
  perform amux.pin_environment_address(o.environment_id,p_account,p_region,p_name,p_profile,p_generation);
end $$;

create function amux.reserve_environment_database(p_op uuid,p_generation bigint,p_pin jsonb)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_environment_operations; a amux.apps;
begin
  if not exists(select from amux.app_environment_operations where id=p_op) then
    perform amux.reserve_initial_database(p_op,p_generation,p_pin);
    return;
  end if;
  o:=amux.lock_runtime_deploy(p_op,p_generation);
  a:=amux.runtime_app(o.app_id,o.environment_id);
  if o.state not in ('awaiting_build','building') or a.id is null or not amux.valid_database_target(p_pin,a.id,a.org_id,a.slug,
       case when a.function_naming_mode='environment_code' then o.environment_id end,a.infra_profile)
    or not exists(select from amux.app_environment_bindings where environment_id=o.environment_id
      and purpose='function_address' and external_id=a.fc_function_name) then
    raise exception 'database_binding_conflict' using errcode='55000';
  end if;
  perform amux.bind_environment_database(o.environment_id,p_generation,p_pin);
end $$;

revoke all on function amux.reserve_environment_database(uuid,bigint,jsonb),
  amux.reserve_environment_function(uuid,bigint,text,text,text,text),
  amux.environment_runtime_secret(jsonb,text,jsonb),amux.read_environment_deploy_target(jsonb) from public,anon,authenticated;
grant execute on function amux.reserve_environment_database(uuid,bigint,jsonb),
  amux.reserve_environment_function(uuid,bigint,text,text,text,text),
  amux.environment_runtime_secret(jsonb,text,jsonb),amux.read_environment_deploy_target(jsonb) to service_role;

-- Prefix ownership survives uninstall. A reservation is not evidence that
-- a ZIP or user file exists. Preserve inventory evidence on idempotent calls.
create or replace function amux.reserve_environment_storage(p_app uuid,p_environment uuid,p_generation bigint,p_pin jsonb,p_op uuid)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_environment_operations; e amux.app_environments; a amux.apps;
  k text:=p_pin->>'purpose'; bucket text:=p_pin->>'bucket'; prefix text;
begin
  if exists(select from amux.apps where id=p_app and multi_environment_enabled_at is not null) then
    o:=amux.lock_runtime_deploy(p_op,p_generation);
    if (o.app_id,o.environment_id) is distinct from (p_app,p_environment)
      or o.state not in ('uploading','awaiting_build','building')
      or (k='artifact' and o.snapshot->>'archiveAttemptId' is distinct from o.attempt_id::text) then
      raise exception 'storage_binding_conflict' using errcode='55000';
    end if;
    a:=amux.runtime_app(p_app,p_environment);
    if a.id is null then raise exception 'storage_binding_conflict' using errcode='55000'; end if;
    select * into strict e from amux.app_environments where id=p_environment;
  else
    e:=amux.lock_initial_environment(p_app);
    if e.id is null or e.id is distinct from p_environment or e.generation is distinct from p_generation then
      raise exception 'storage_binding_conflict' using errcode='55000';
    end if;
    select * into strict a from amux.apps where id=p_app;
    if p_op is not null then
      perform amux.assert_environment_fence(p_app,p_environment,p_op,p_generation);
      if not exists(select from amux.app_lifecycle_operations where id=p_op and kind='deploy'
           and (k='storage' or snapshot->>'archiveAttemptId'=attempt_id::text)) then
        raise exception 'storage_binding_conflict' using errcode='55000';
      end if;
    elsif k='artifact' then
      raise exception 'storage_binding_conflict' using errcode='55000';
    end if;
  end if;
  prefix:=case when a.function_naming_mode='environment_code'
     then (case when k='storage' then 'env-files/' else 'env-deployments/' end)||e.id||'/'
     else (case when k='storage' then 'app-files/' else 'apps/' end)||a.id||'/' end;
  if not coalesce(k in ('storage','artifact') and bucket ~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'
      and (k<>'storage' or coalesce(nullif(btrim(a.oss_bucket),''),bucket)=bucket)
      and p_pin->>'account' ~ '^[0-9]+$' and p_pin->>'region' ~ '^[a-z0-9-]+$'
      and p_pin=jsonb_build_object('purpose',k,'prefix',prefix,'bucket',bucket,'account',p_pin->>'account',
        'region',p_pin->>'region','profile',a.infra_profile),false)
    or exists(select from amux.app_environment_bindings b where b.environment_id=e.id and b.purpose<>'cron'
      and (b.account_id<>p_pin->>'account' or b.region<>p_pin->>'region' or b.infra_profile is distinct from a.infra_profile
        or (b.purpose=k and (b.subpath<>prefix or not b.is_exclusive or b.generation>e.generation
          or b.external_id is distinct from bucket or b.resource_locator<>'oss:'||bucket)))) then
    raise exception 'storage_binding_conflict' using errcode='55000';
  end if;
  insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
    subpath,infra_profile,manager,external_id,generation)
  values(e.id,k,p_pin->>'account',p_pin->>'region','oss:'||bucket,prefix,a.infra_profile,'platform',bucket,e.generation)
  on conflict (environment_id,purpose,account_id,region,resource_locator,subpath) do nothing;
exception when unique_violation or exclusion_violation then
  raise exception 'storage_binding_conflict' using errcode='55000';
end $$;
revoke all on function amux.reserve_environment_storage(uuid,uuid,bigint,jsonb,uuid) from public,anon,authenticated;
grant execute on function amux.reserve_environment_storage(uuid,uuid,bigint,jsonb,uuid) to service_role;
