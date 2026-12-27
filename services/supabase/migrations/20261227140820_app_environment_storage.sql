-- Prefix ownership survives uninstall. A reservation is not evidence that
-- a ZIP or user file exists. Preserve inventory evidence on idempotent calls.
create function amux.reserve_environment_storage(p_app uuid,p_environment uuid,p_generation bigint,p_pin jsonb,p_op uuid)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; a amux.apps;
  k text:=p_pin->>'purpose'; bucket text:=p_pin->>'bucket'; prefix text;
begin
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
