-- A reservation records where DDL may run, never that DDL succeeded.
-- Endpoints are a credential-free admin/runtime host:port pair.
create function amux.valid_database_target(p_pin jsonb,p_app uuid,p_org uuid,p_slug text,
  p_modern_env uuid,p_profile text) returns boolean language sql immutable set search_path=pg_catalog as $$
  select coalesce(jsonb_typeof(p_pin)='object'
    and (p_pin->>'account') ~ '^[0-9]+$' and (p_pin->>'region') ~ '^[a-z0-9-]+$'
    and (p_pin->>'instance') ~ '^[A-Za-z0-9_-]+$'
    and (p_pin->>'endpoints') ~ '^[A-Za-z0-9.-]+:[0-9]{1,5}/[A-Za-z0-9.-]+:[0-9]{1,5}$'
    and p_pin=jsonb_build_object('account',p_pin->>'account','region',p_pin->>'region',
      'instance',p_pin->>'instance','endpoints',p_pin->>'endpoints','profile',p_profile,
      'database','tc_org_'||replace(p_org::text,'-',''),
      'schema',coalesce('env_'||replace(p_modern_env::text,'-',''),
        'app_'||left(regexp_replace(lower(p_slug),'[^a-z0-9]+','_','g'),26)||'_'||replace(p_app::text,'-','')),
      'role',coalesce('env_'||replace(p_modern_env::text,'-',''),'app_'||replace(p_app::text,'-','_')),
      'reader',coalesce('env_sql_'||replace(p_modern_env::text,'-',''),'app_sql_'||replace(p_app::text,'-','_'))),false)
$$;

create function amux.bind_environment_database(p_env uuid,p_generation bigint,p_pin jsonb)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare instance text:=p_pin->>'instance'; db text:=instance||'/'||(p_pin->>'database');
  schema_id text:=db||'/'||(p_pin->>'schema'); login_id text:=instance||'/'||(p_pin->>'role');
  reader_id text:=instance||'/'||(p_pin->>'reader');
begin
  if exists(select from amux.app_environment_bindings b where b.environment_id=p_env and b.purpose<>'cron'
      and (b.account_id<>p_pin->>'account' or b.region<>p_pin->>'region'
        or b.infra_profile is distinct from (p_pin->>'profile')
        or (b.purpose in ('database','schema','role') and (
          not b.is_exclusive or b.generation>p_generation
          or b.evidence->>'version' is distinct from (p_pin->>'endpoints')
          or b.resource_locator is distinct from b.purpose||':'||b.external_id
          or b.external_id is null
          or (b.purpose='database' and (b.external_id<>db or b.subpath<>p_pin->>'schema'))
          or (b.purpose='schema' and (b.external_id<>schema_id or b.subpath<>''))
          or (b.purpose='role' and (b.external_id not in (login_id,reader_id) or b.subpath<>'')))))) then
    raise exception 'database_binding_conflict' using errcode='55000';
  end if;
  insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
    subpath,infra_profile,manager,external_id,generation,evidence)
  select p_env,k,p_pin->>'account',p_pin->>'region',k||':'||v,sub,p_pin->>'profile','platform',v,p_generation,
    jsonb_build_object('version',p_pin->>'endpoints')
  from (values ('database',db,p_pin->>'schema'),('schema',schema_id,''),('role',login_id,''),('role',reader_id,'')) t(k,v,sub)
  on conflict (environment_id,purpose,account_id,region,resource_locator,subpath) do nothing;
exception when unique_violation or exclusion_violation then
  raise exception 'database_binding_conflict' using errcode='55000';
end $$;

create function amux.reserve_environment_database(p_op uuid,p_generation bigint,p_pin jsonb)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_lifecycle_operations; a amux.apps;
begin
  select * into o from amux.app_lifecycle_operations where id=p_op and kind='deploy';
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  perform amux.assert_environment_fence(o.app_id,o.environment_id,p_op,p_generation);
  select * into strict a from amux.apps where id=o.app_id;
  if not amux.valid_database_target(p_pin,a.id,a.org_id,a.slug,
       case when a.function_naming_mode='environment_code' then o.environment_id end,a.infra_profile)
    or not exists(select from amux.app_environment_bindings where environment_id=o.environment_id
      and purpose='function_address' and external_id=a.fc_function_name) then
    raise exception 'database_binding_conflict' using errcode='55000';
  end if;
  perform amux.bind_environment_database(o.environment_id,p_generation,p_pin);
end $$;

-- app_copy_worker_checkpoint validates the lease and holds this row lock.
-- Entering git_ready is the last durable step before external schema writes.
create function amux.guard_copy_database() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare pin jsonb:=new.resources->'targetDatabase';
begin
  if (old.resources ? 'targetDatabase' and old.resources->'targetDatabase' is distinct from pin)
    or (pin is not null and not (old.resources ? 'targetDatabase')
      and (old.stage<>'snapshot_validated' or new.stage<>'git_ready' or not (new.resources ? 'snapshotRef')))
    or (new.stage='git_ready' and old.stage<>new.stage and new.resources ? 'snapshotRef'
      and new.target_naming_mode is not null and pin is null)
    or (pin is not null and not amux.valid_database_target(pin,new.target_app_id,new.target_org_id,
      new.target_slug,new.target_environment_id,new.resources->>'targetInfraProfile')) then
    raise exception 'app_copy_invalid_checkpoint' using errcode='22023';
  end if;
  -- The app and its initial mapping now exist in the same publish transaction.
  if new.status='succeeded' and old.status<>'succeeded' and new.target_environment_id is not null
      and new.resources->'schemaProvisioned'='true'::jsonb then
    if pin is null or amux.initial_app_environment(new.target_app_id) is distinct from new.target_environment_id then
      raise exception 'app_copy_invalid_checkpoint' using errcode='22023';
    end if;
    perform amux.bind_environment_database(new.target_environment_id,0,pin);
  end if;
  return new;
end $$;
create trigger guard_copy_database before update on amux.app_copy_jobs
  for each row execute function amux.guard_copy_database();
revoke all on function amux.guard_copy_database(),
  amux.valid_database_target(jsonb,uuid,uuid,text,uuid,text), amux.bind_environment_database(uuid,bigint,jsonb),
  amux.reserve_environment_database(uuid,bigint,jsonb) from public,anon,authenticated,service_role;
grant execute on function amux.reserve_environment_database(uuid,bigint,jsonb) to service_role;
