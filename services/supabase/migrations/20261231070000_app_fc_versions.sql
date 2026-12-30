-- B1 owns serialization. A new definer calls the existing admission checks,
-- never the other way round. Do not replace or transfer the original owners.
do $preflight$
begin
  if exists(select from unnest(array[
      'amux.environment_operation(uuid,uuid,uuid,text,jsonb)',
      'amux.assert_environment_fence(uuid,uuid,uuid,bigint)',
      'amux.operation_fence(amux.app_environment_operations)',
      'amux.runtime_app(uuid,uuid)']) sig where not has_function_privilege(current_user,sig,'execute'))
    or exists(select from unnest(array['amux.actors','amux.app_environments','amux.app_environment_operations',
      'amux.app_environment_bindings','amux.app_environment_drains','amux.app_environment_gateways',
      'amux.environment_gateway_dependencies']) t
      where not has_table_privilege(current_user,t,'select') or row_security_active(t::regclass))
    or not has_column_privilege(current_user,'amux.app_environments','generation','update')
    or not has_table_privilege(current_user,'amux.app_environment_operations','insert')
  then raise exception 'fc_operation_precheck' using errcode='42501'; end if;
end $preflight$;

alter table amux.app_environment_operations
  drop constraint app_environment_operations_kind_check,
  drop constraint app_environment_operations_check,
  add constraint app_environment_operations_kind_check check(kind in ('deploy','undeploy','adopt','rollback','gc')),
  add constraint app_environment_operations_attempt_check check(
    (kind='deploy' and attempt_id is not null and token is not null)
    or (kind<>'deploy' and attempt_id is null and token is null)),
  add unique(environment_id,id);

-- No row = legacy. Do not seed, infer or reset from pilot flags or aliases.
create table amux.app_environment_fc_state (
  app_id uuid not null, environment_id uuid primary key,
  account_id text not null check(account_id ~ '^[0-9]+$'),
  region text not null check(region<>''),
  function_id text not null check(function_id<>''),
  function_name text not null check(function_name<>''),
  mode text not null check(mode in ('adopting','stable')),
  foreign key(app_id,environment_id) references amux.app_environments(app_id,id) on delete cascade,
  unique(account_id,region,function_id)
);

-- A publishing intent exists before the provider assigns its immutable ID.
-- Bind history to its own target even after a same-name function recreation.
create table amux.app_environment_fc_versions (
  app_id uuid not null, environment_id uuid not null,
  operation_id uuid primary key, deployment_id uuid,
  account_id text not null check(account_id ~ '^[0-9]+$'),
  region text not null check(region<>''),
  function_id text not null check(function_id<>''),
  function_name text not null check(function_name<>''),
  version_id text check(version_id ~ '^[1-9][0-9]*$'),
  source text not null check(source in ('adopt','deploy')),
  status text not null check(status in ('publishing','candidate','serving','retained','failed','deleting','deleted')),
  created_at timestamptz not null default clock_timestamp(),
  switched_at timestamptz, failed_at timestamptz, deleted_at timestamptz,
  check(source='adopt' or deployment_id is not null),
  check(version_id is not null or status in ('publishing','failed')),
  check(status not in ('serving','retained') or switched_at is not null),
  check(status<>'failed' or failed_at is not null),
  check((status='deleted')=(deleted_at is not null)),
  unique(account_id,region,function_id,version_id),
  foreign key(app_id,environment_id) references amux.app_environments(app_id,id) on delete cascade,
  foreign key(environment_id,operation_id) references amux.app_environment_operations(environment_id,id),
  foreign key(environment_id,deployment_id) references amux.app_environment_deployments(environment_id,id)
);
create unique index environment_fc_serving on amux.app_environment_fc_versions(environment_id) where status='serving';
alter table amux.app_environment_fc_state enable row level security;
alter table amux.app_environment_fc_versions enable row level security;
revoke all on amux.app_environment_fc_state,amux.app_environment_fc_versions from public,anon,authenticated,service_role;

create function amux.read_fc_mode(p_app uuid,p_environment uuid)
returns text language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if (amux.runtime_app(p_app,p_environment)).id is null then
    raise exception 'not_found' using errcode='PT404';
  end if;
  return coalesce((select mode from amux.app_environment_fc_state
    where app_id=p_app and environment_id=p_environment),'legacy');
end $$;

-- A1 deploy is already disabled by b1_legacy_writer on multi apps, and
-- activation drains A1 writers. Refuse both B1 legacy write paths under
-- the same app lock, even when a downgraded server omits every C1 check.
create function amux.guard_fc_legacy_writer() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_environment_fc_state where environment_id=new.environment_id) then
    raise exception 'versioned_entry_required' using errcode='PT409';
  end if;
  return new;
end $$;
create trigger guard_fc_legacy_writer before insert on amux.app_environment_operations
  for each row when (new.kind in ('deploy','undeploy')) execute function amux.guard_fc_legacy_writer();

-- Only non-deployment operations use this entry point. First deployment
-- starts in B2 before a function ID exists. A verified switch and a
-- version-aware uninstall require their own transactions, never a flag
-- allowing a legacy caller to bypass the guard.
create function amux.begin_fc_operation(p_user uuid,p_app uuid,p_environment uuid,p_target jsonb,
  p_kind text,p_key text,p_generation text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  e amux.app_environments; o amux.app_environment_operations; b amux.app_environment_bindings;
  a amux.apps; actor uuid; mode_now text; target jsonb;
  digest text:=encode(sha256(convert_to(jsonb_build_array(p_kind,p_key,p_generation,p_target)::text,'UTF8')),'hex');
begin
  if not coalesce(p_kind in ('adopt','rollback','gc') and btrim(p_key)<>'' and p_generation ~ '^(0|[1-9][0-9]{0,18})$',false)
    then raise exception 'invalid_fc_operation' using errcode='PT400'; end if;
  -- Acquires B1 app/snapshot/runtime/owner locks and checks active multi,
  -- admin, freeze, secrets, copy, and outstanding app-wide operations.
  perform amux.environment_operation(p_user,p_app,p_environment,'read','{}');
  select * into strict e from amux.app_environments where app_id=p_app and id=p_environment for no key update;
  if e.protected or exists(select from amux.app_environment_drains where app_id=p_app)
    or exists(select from amux.environment_gateway_dependencies where app_id=p_app)
    or exists(select from amux.app_environment_gateways where app_id=p_app)
    then raise exception 'fc_operation_blocked' using errcode='PT409'; end if;
  a:=amux.runtime_app(p_app,p_environment);
  select id into strict actor from amux.actors where team_id=a.team_id and user_id=p_user;
  select * into o from amux.app_environment_operations where environment_id=p_environment and finished_at is null for update;
  if found and o.request_key<>p_key then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
  select * into b from amux.app_environment_bindings where environment_id=p_environment and purpose='function';
  target:=jsonb_build_object('appId',p_app,'environmentId',p_environment,'functionId',b.external_id,
    'functionName',a.fc_function_name,'accountId',b.account_id,'region',b.region);
  if not found or not coalesce(b.manager='platform' or (b.manager='legacy' and b.generation=0),false)
    or not b.is_exclusive or b.generation>e.generation or b.subpath<>''
    or b.external_id is null or b.external_id !~ '^[A-Za-z0-9_-]{1,128}$'
    or b.resource_locator<>'function:'||b.external_id
    or not exists(select from amux.app_environment_bindings addr where addr.environment_id=e.id
      and addr.purpose='function_address' and addr.is_exclusive and addr.subpath='' and addr.generation<=e.generation
      and addr.account_id=b.account_id and addr.region=b.region and addr.external_id=a.fc_function_name
      and addr.resource_locator='function_address:'||a.fc_function_name and addr.infra_profile is not distinct from a.infra_profile)
    or b.region is distinct from a.fc_region or b.infra_profile is distinct from a.infra_profile
    or b.evidence->>'functionName' is distinct from a.fc_function_name or p_target is distinct from target
    then raise exception 'conflicting_function_binding' using errcode='PT409'; end if;
  select mode into mode_now from amux.app_environment_fc_state where environment_id=p_environment
    and (account_id,region,function_id,function_name)=(b.account_id,b.region,b.external_id,a.fc_function_name);
  if not found and exists(select from amux.app_environment_fc_state where environment_id=p_environment) then
    raise exception 'conflicting_function_binding' using errcode='PT409';
  end if;
  if o.id is not null then
    if o.actor_id<>actor or o.kind<>p_kind or o.begin_hash<>digest then
      raise exception 'operation_key_conflict' using errcode='PT409';
    end if;
    perform amux.assert_environment_fence(p_app,p_environment,o.id,o.generation);
    return amux.operation_fence(o);
  end if;
  if e.generation::text<>p_generation or (p_kind='adopt' and mode_now is not null)
    or (p_kind<>'adopt' and mode_now is distinct from 'stable')
    or exists(select from amux.app_environment_operations where environment_id=p_environment and request_key=p_key)
    then raise exception 'snapshot_stale' using errcode='PT409'; end if;
  if p_kind='adopt' then
    insert into amux.app_environment_fc_state(app_id,environment_id,account_id,region,function_id,function_name,mode)
      values(p_app,p_environment,b.account_id,b.region,b.external_id,a.fc_function_name,'adopting');
  end if;
  update amux.app_environments set generation=generation+1 where id=p_environment;
  insert into amux.app_environment_operations(app_id,environment_id,generation,actor_id,binding_revision,
      kind,request_key,begin_hash,state,snapshot)
    values(p_app,p_environment,e.generation+1,actor,e.binding_revision,p_kind,p_key,digest,'pending',
      jsonb_build_object('fcTarget',target)) returning * into o;
  perform amux.assert_environment_fence(p_app,p_environment,o.id,o.generation);
  return amux.operation_fence(o);
end $$;

revoke all on function amux.guard_fc_legacy_writer() from public,anon,authenticated,service_role;
revoke all on function amux.read_fc_mode(uuid,uuid),amux.begin_fc_operation(uuid,uuid,uuid,jsonb,text,text,text)
  from public,anon,authenticated;
grant execute on function amux.read_fc_mode(uuid,uuid),amux.begin_fc_operation(uuid,uuid,uuid,jsonb,text,text,text)
  to service_role;
