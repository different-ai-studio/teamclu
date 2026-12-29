-- FC addresses functions by name, but its provider identity is functionId.
-- Capture both from the same locked shadow registration / deployment.
create function amux.pin_environment_function_name() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare fname text;
begin
  select a.fc_function_name into fname from amux.apps a join amux.app_environments e on e.app_id=a.id
    where e.id=new.environment_id;
  if tg_op='UPDATE' and old.evidence->>'functionName' is not null and
     old.evidence->>'functionName' is distinct from fname then
    raise exception 'conflicting_function_binding' using errcode='55000';
  end if;
  if fname is not null then
    new.evidence:=coalesce(new.evidence,'{}'::jsonb)||jsonb_build_object('functionName',fname);
  end if;
  return new;
end $$;
create trigger pin_environment_function_name before insert or update on amux.app_environment_bindings
  for each row when (new.purpose='function') execute function amux.pin_environment_function_name();

-- A function ID is retired on uninstall. Its address remains exclusive so
-- retained log topics cannot silently become another environment's topics.
create unique index environment_reserved_address on amux.app_environment_bindings(environment_id)
  where purpose='function_address';

create function amux.pin_environment_address(p_env uuid,p_account text,p_region text,p_name text,p_profile text,p_generation bigint)
returns void language plpgsql security definer set search_path=pg_catalog as $$
begin
  if not coalesce(p_name ~ '^[A-Za-z0-9_-]{1,128}$' and p_account ~ '^[0-9]+$' and btrim(p_region)<>'',false)
    or exists (select from amux.app_environment_bindings where environment_id=p_env and purpose<>'cron'
      and (account_id<>p_account or region<>p_region or infra_profile is distinct from p_profile)) then
    raise exception 'conflicting_function_binding' using errcode='55000';
  end if;
  insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
    infra_profile,manager,external_id,generation)
  values(p_env,'function_address',p_account,p_region,'function_address:'||p_name,p_profile,'platform',p_name,p_generation)
  on conflict (environment_id,purpose,account_id,region,resource_locator,subpath) do nothing;
exception when unique_violation or exclusion_violation then
  raise exception 'conflicting_function_binding' using errcode='55000';
end $$;

-- Runs after shadow registration has finished refreshing its physical IDs.
-- Storage supplies the original account even for historical uninstalls.
create function amux.pin_initial_environment_address() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare a amux.apps; b amux.app_environment_bindings;
begin
  select * into a from amux.apps where id=new.app_id;
  if a.fc_function_name is not null then
    select * into b from amux.app_environment_bindings where environment_id=new.initial_environment_id
      and purpose in ('function','storage','log') limit 1;
    if found then
      perform amux.pin_environment_address(new.initial_environment_id,b.account_id,b.region,
        a.fc_function_name,a.infra_profile,0);
    end if;
  end if;
  return new;
end $$;
create trigger pin_initial_environment_address after insert or update of phase on amux.app_environment_migrations
  for each row when (new.phase in ('shadow','active')) execute function amux.pin_initial_environment_address();

create function amux.reserve_environment_function(p_op uuid,p_generation bigint,p_account text,p_region text,p_name text,p_profile text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_lifecycle_operations;
begin
  select * into o from amux.app_lifecycle_operations where id=p_op and kind='deploy';
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  perform amux.assert_environment_fence(o.app_id,o.environment_id,p_op,p_generation);
  if not exists (select from amux.apps where id=o.app_id and fc_function_name=p_name and fc_region=p_region
      and infra_profile is not distinct from p_profile and fc_status in ('building','awaiting_build')) then
    raise exception 'conflicting_function_binding' using errcode='55000';
  end if;
  perform amux.pin_environment_address(o.environment_id,p_account,p_region,p_name,p_profile,p_generation);
end $$;
revoke all on function amux.pin_environment_address(uuid,text,text,text,text,bigint),
  amux.pin_initial_environment_address(),amux.commit_environment_deploy(uuid,bigint,jsonb)
  from public,anon,authenticated,service_role;
revoke all on function amux.reserve_environment_function(uuid,bigint,text,text,text,text) from public,anon,authenticated;
grant execute on function amux.reserve_environment_function(uuid,bigint,text,text,text,text) to service_role;

-- Single snapshot, never expose credentials, tokens or user-configured env.
create function amux.read_app_environment_resources(p_app uuid,p_environment uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select jsonb_build_object('app',jsonb_build_object(
      'id',a.id,'org_id',a.org_id,'slug',a.slug,'app_code',a.app_code,'infra_profile',a.infra_profile,
      'function_naming_mode',a.function_naming_mode,'fc_function_name',a.fc_function_name,
      'fc_region',a.fc_region,'oss_bucket',a.oss_bucket),
    'environmentId',e.id,'code',e.code,'generation',e.generation,'currentDeploymentId',e.current_deployment_id,
    'bindings',coalesce((select jsonb_agg(jsonb_build_object(
      'purpose',b.purpose,'is_exclusive',b.is_exclusive,'external_id',b.external_id,'resource_locator',b.resource_locator,
      'account_id',b.account_id,'region',b.region,'infra_profile',b.infra_profile,'subpath',b.subpath,
      'generation',b.generation,'evidence',b.evidence,'manager',b.manager) order by b.id)
      from amux.app_environment_bindings b where b.environment_id=e.id),'[]'::jsonb))
  from amux.apps a join amux.app_environment_migrations m on m.app_id=a.id
    join amux.app_environments e on e.app_id=a.id and e.id=m.initial_environment_id
  where a.id=p_app and e.id=p_environment and m.phase='active' and e.lifecycle='active'
$$;
revoke all on function amux.read_app_environment_resources(uuid,uuid) from public,anon,authenticated;
grant execute on function amux.read_app_environment_resources(uuid,uuid) to service_role;

-- The confirmed provider read and its matching deployment become visible
-- together. The original fenced commit checks the token, generation and replay.
create or replace function amux.finalize_environment_deploy(p_op uuid,p_generation bigint,p_result jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare a amux.apps; env uuid; proof jsonb:=p_result->'functionBinding'; bound amux.app_environment_bindings;
begin
  perform amux.commit_environment_deploy(p_op,p_generation,p_result);
  select * into a from amux.apps where id=(select app_id from amux.app_lifecycle_operations where id=p_op);
  if proof is null and p_result->>'status'='succeeded' then
    raise exception 'invalid_function_binding' using errcode='55000';
  end if;
  if proof is not null then
    env:=amux.initial_app_environment(a.id);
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
  return to_jsonb(a);
end $$;

-- Only the fenced success of an uninstall retires the deleted provider IDs.
-- Retain logs, files, deployment history and the app's reserved function name.
create function amux.retire_environment_compute() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  delete from amux.app_environment_bindings where environment_id=new.environment_id
    and purpose in ('function','trigger','endpoint');
  return new;
end $$;
create trigger retire_environment_compute after update on amux.app_lifecycle_operations
  for each row when (new.environment_id is not null and new.kind='undeploy' and new.status='succeeded')
  execute function amux.retire_environment_compute();
revoke all on function amux.retire_environment_compute(),amux.pin_environment_function_name()
  from public,anon,authenticated,service_role;
-- Shadow refresh inserts replacements before pruning the obsolete ID.
-- Enforce uniqueness at transaction end, including concurrent registrations.
alter table amux.app_environment_bindings
  add constraint environment_single_function exclude using gist (environment_id with =)
    where (purpose='function') deferrable initially deferred,
  add constraint environment_function_address exclude using gist
    (account_id with =,region with =,(evidence->>'functionName') with =)
    where (purpose='function') deferrable initially deferred;
