-- Owner-provisioned private routing inventory. No default mapping, no v1 backfill.
-- The suffix denotes a platform-controlled private DNS zone or a trusted
-- Host injected at a fixed private proxy. It is never supplied by a client.
create table amux.app_api_scoped_placements (
  gateway_environment_id uuid not null references amux.app_api_environments(id),
  app_id uuid not null,
  app_environment_id uuid not null,
  private_suffix text not null check(length(private_suffix)<=218 and
    private_suffix ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'),
  host_id uuid not null default gen_random_uuid(),
  gateway_host text generated always as ('e-'||replace(host_id::text,'-','')||'.'||private_suffix) stored unique,
  primary key(gateway_environment_id,app_environment_id),
  foreign key(app_id,app_environment_id) references amux.app_environments(app_id,id) on delete cascade
);
create index app_api_scoped_placement_lookup on amux.app_api_scoped_placements(app_id,app_environment_id);
-- Pin the independently verified trigger URL and physical IDs for the serving
-- attempt. Never derive an allowlist from the runtime projection being checked.
create table amux.app_api_scoped_origins (
  app_environment_id uuid primary key,
  attempt_id uuid not null,
  function_id text not null check(function_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  trigger_id text not null check(trigger_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  upstream_origin text not null unique check(
    upstream_origin ~ '^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9]([a-z0-9-]{0,57}[a-z0-9])?-vpc\.fcapp\.run$'),
  foreign key(app_environment_id,attempt_id)
    references amux.app_environment_deployments(environment_id,verified_id) on delete cascade
);
alter table amux.app_api_scoped_placements enable row level security;
alter table amux.app_api_scoped_origins enable row level security;
revoke all on amux.app_api_scoped_placements,amux.app_api_scoped_origins from public,anon,authenticated,service_role;

-- Serialize changes with B1 grant preparation, including previously absent
-- candidates. A removal and restoration must not preserve old grant evidence.
create trigger scoped_placement_revision after insert or update or delete on amux.app_api_scoped_placements
  for each row execute function amux.app_api_scope_revision();

create function amux.app_api_scoped_origin_revision() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare env uuid:=coalesce(new.app_environment_id,old.app_environment_id); app uuid;
begin
  if tg_op='UPDATE' then
    if old.app_environment_id<>new.app_environment_id then
      raise exception 'immutable_scope' using errcode='23514';
    end if;
    if new is not distinct from old then return new; end if;
  end if;
  select app_id into app from amux.app_environments where id=env;
  if found then perform amux.bump_environment_bindings(array[app],env); end if;
  return coalesce(new,old);
end $$;
revoke all on function amux.app_api_scoped_origin_revision() from public,anon,authenticated,service_role;
create trigger scoped_origin_revision after insert or update or delete on amux.app_api_scoped_origins
  for each row execute function amux.app_api_scoped_origin_revision();

create function amux.app_api_scoped_placement(
  p_actor uuid,p_caller uuid,p_ce uuid,p_target uuid,p_te uuid,p_op uuid,p_method text,p_path text
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare callers uuid[]; targets uuid[];
begin
  perform amux.app_api_lock_grant_pair(p_actor,p_caller,p_ce,p_target,p_te);
  if p_path='/internal/api/v1/teamclu-readiness' then
    raise exception 'app_api_reserved_probe' using errcode='PT409';
  end if;
  callers:=array(select gateway_environment_id from amux.app_api_scoped_placements
    where app_id=p_caller and app_environment_id=p_ce order by 1);
  targets:=array(select gateway_environment_id from amux.app_api_scoped_placements
    where app_id=p_target and app_environment_id=p_te order by 1);
  if cardinality(array(select unnest(callers) intersect select unnest(targets)))<>1 then
    raise exception 'app_api_ambiguous_environment' using errcode='PT409';
  end if;
  perform from amux.app_api_operations o
    join amux.app_api_operation_versions v on v.app_id=o.app_id and v.operation_id=o.id
    join amux.app_api_document_publications d on d.app_id=v.app_id and d.document_id=v.document_id
    where o.app_id=p_target and o.id=p_op and o.method=p_method and o.path=p_path
      and o.retiring_at is null and o.retired_at is null for share of o;
  if not found then raise exception 'app_api_operation_conflict' using errcode='PT409'; end if;
  return jsonb_build_object(
    'caller',jsonb_build_object('appId',p_caller,'appEnvironmentId',p_ce,'gatewayEnvironmentIds',callers),
    'target',jsonb_build_object('appId',p_target,'appEnvironmentId',p_te,'gatewayEnvironmentIds',targets));
end $$;

-- Existing identity validation checks A2, suspension, lifecycle, withdrawal,
-- and secret revision. Join the scoped row too so legacy fallback cannot pass.
create function amux.app_api_scoped_binding(p_gateway uuid,p_app uuid,p_env uuid,p_role text)
returns jsonb language sql stable strict security definer set search_path=pg_catalog as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'gatewayEnvironmentId',p_gateway,'appId',p_app,'appEnvironmentId',p_env,
    'teamId',n.team_id,'reservationId',i.reservation_id,'revision',i.revision,'role',i.role,
    'secretId',i.secret_id,'keyId',i.key_id,'thumbprint',i.thumbprint))
  from amux.app_api_environment_identity(p_gateway,p_app,p_env,p_role) n
    join amux.app_api_environment_identities i on i.reservation_id=n.reservation_id
    join amux.app_api_scoped_placements p on p.gateway_environment_id=i.environment_id
      and p.app_id=i.app_id and p.app_environment_id=i.app_environment_id
  where (i.environment_id,i.app_id,i.app_environment_id,i.role)=(p_gateway,p_app,p_env,p_role)
$$;

-- An unsuccessful later attempt does not replace the serving pointer. Require
-- exactly one of each B1 physical binding in the same account/region/profile.
create function amux.app_api_scoped_origin(p_gateway uuid,p_app uuid,p_env uuid)
returns jsonb language sql stable strict security definer set search_path=pg_catalog as $$
  select jsonb_build_object('gatewayHost',p.gateway_host,'upstreamOrigin',m.upstream_origin,'attemptId',d.id)
  from amux.app_api_scoped_placements p
    join amux.app_environments e on e.id=p.app_environment_id and e.app_id=p.app_id
    join amux.app_api_scoped_origins m on m.app_environment_id=e.id and m.attempt_id=e.current_deployment_id
    join amux.app_environment_deployments d on d.environment_id=e.id and d.verified_id=m.attempt_id
    join amux.runtime_app(p_app,p_env) a on a.id=e.app_id
  where (p.gateway_environment_id,p.app_id,p.app_environment_id)=(p_gateway,p_app,p_env)
    and amux.app_api_scoped_binding(p_gateway,p_app,p_env,'provider') is not null
    and a.fc_status='live' and a.fc_endpoint in (m.upstream_origin,m.upstream_origin||'/')
    and split_part(m.upstream_origin,'.',2)=a.fc_region||'-vpc'
    and d.generation>0 and d.generation<=e.generation and d.finished_at is not null
    and exists(select from amux.app_environment_operations o where o.app_id=p_app and o.environment_id=e.id
      and o.attempt_id=d.id and o.kind='deploy' and o.state='succeeded' and o.finished_at is not null
      and o.generation=d.generation and o.source_ref=d.source_ref)
    and (select count(*)=3 and count(distinct b.purpose)=3 and count(distinct b.account_id)=1
      and bool_and((b.is_exclusive and b.account_id ~ '^[0-9]+$' and b.region=a.fc_region
        and b.infra_profile is not distinct from a.infra_profile and b.subpath=''
        and b.resource_locator=b.purpose||':'||b.external_id and b.generation<=d.generation
        and case b.purpose
          when 'function' then b.external_id=m.function_id and b.evidence->>'functionName'=a.fc_function_name
          when 'trigger' then b.external_id=m.trigger_id
          when 'function_address' then b.external_id=a.fc_function_name end) is true)
      from amux.app_environment_bindings b where b.environment_id=e.id
        and b.purpose in ('function','function_address','trigger'))
$$;

revoke all on function amux.app_api_scoped_placement(uuid,uuid,uuid,uuid,uuid,uuid,text,text),
  amux.app_api_scoped_binding(uuid,uuid,uuid,text),amux.app_api_scoped_origin(uuid,uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function amux.app_api_scoped_placement(uuid,uuid,uuid,uuid,uuid,uuid,text,text),
  amux.app_api_scoped_binding(uuid,uuid,uuid,text),amux.app_api_scoped_origin(uuid,uuid,uuid)
  to service_role;
