alter table amux.app_environments
  add column frozen boolean not null default false,
  add column protected boolean not null default false;

-- A1 receipts hash the entire facts record. Pin the original environment
-- projection so default or future columns cannot invalidate stored receipts.
-- Non-default B1 policy must invalidate an old revert even before activation.
create or replace function amux.app_environment_audit(p_app_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
with target as (
  select a.id, a.default_environment_id, a.default_work_environment_id, a.multi_environment_enabled_at,
    a.function_naming_mode, to_jsonb(m) as migration, case when e.id is not null then
      (select to_jsonb(original) from (select e.id,e.app_id,e.name,e.code,e.branch,e.binding_revision,
        e.lifecycle,e.generation,e.desired_config_ref,e.current_deployment_id,e.latest_attempt_id,e.created_at) original)
      || case when e.frozen or e.protected then jsonb_build_object('frozen',e.frozen,'protected',e.protected)
              else '{}'::jsonb end end as environment,
    (select count(*) from amux.app_environments where app_id=a.id) as n,
    array(select to_jsonb(b) from amux.app_environment_bindings b where b.environment_id=e.id order by b.id) as bindings,
    array(select to_jsonb(d) from amux.app_environment_deployments d where d.environment_id=e.id order by d.id) as deployments
  from amux.apps a left join amux.app_environment_migrations m on m.app_id=a.id
    left join amux.app_environments e on e.id=m.initial_environment_id and e.app_id=a.id where a.id=$1
), facts as (
  select t.*, migration->'checkpoint' as cp from target t
)
select jsonb_build_object(
  'appId',id,'initialId',migration->'initial_environment_id','count',n,
  'defaultId',default_environment_id,'workId',default_work_environment_id,
  'multi',multi_environment_enabled_at is not null,'mode',function_naming_mode,
  'phase',migration->'phase','cutover',migration->'cutover_generation','revision',migration->'source_revision',
  'code',environment->'code','lifecycle',environment->'lifecycle','branch',environment->'branch',
  'generation',environment->'generation','bindingRevision',environment->'binding_revision',
  'current',cp->'current','deployed',cp->'deployed','historicalId',cp->'historicalId','recovery',cp->'recovery',
  'servingId',(select d->'source_ref' from unnest(deployments) d where d->'id'=environment->'current_deployment_id'),
  'attemptId',(select d->'source_ref' from unnest(deployments) d where d->'id'=environment->'latest_attempt_id'),
  'configValid',environment->>'desired_config_ref'=encode(sha256(convert_to((cp->'current')::text,'UTF8')),'hex')
    and not exists(select from unnest(deployments) d where d->>'source_ref'=cp->>'historicalId'
      and d->>'config_ref' is distinct from case when jsonb_typeof(cp->'deployed')='object'
        then encode(sha256(convert_to((cp->'deployed')::text,'UTF8')),'hex') end),
  'bindings',array(select jsonb_build_object(
    'kind',b->'purpose','account',b->'account_id','region',b->'region','id',b->'external_id',
    'locator',b->'resource_locator','prefix',b->'subpath','profile',b->'infra_profile','exclusive',b->'is_exclusive',
    'manager',b->'manager','generation',b->'generation','hasCredential',b->>'credential_ref' is not null,'evidence',b->'evidence')
    from unnest(bindings) b),
  'deployments',array(select jsonb_build_object(
    'id',d->'source_ref','status',d->'status','git',d->'git_sha','artifact',d->'artifact_digest',
    'recoverable',d->'recoverable','generation',d->'generation','verified',d->>'verified_at' is not null,
    'scoped',d->>'id'=amux.shadow_deployment_id($1,d->>'source_ref')::text
      and d->>'idempotency_key'='shadow:'||(d->>'source_ref'))
    from unnest(deployments) d),
  'targetRevision',encode(sha256(convert_to(to_jsonb(f)::text,'UTF8')),'hex')
) from facts f
$$;

-- Per-actor overrides are children of the actual TeamClu membership. The
-- platform's app_grants mirror is deleted/reinserted even for a level edit.
create table amux.app_environment_permissions (
  app_id uuid not null,
  app_environment_id uuid not null,
  member_id uuid not null,
  level text not null check (level in ('none','read','write','admin')),
  primary key (app_id,app_environment_id,member_id),
  foreign key (app_id,app_environment_id) references amux.app_environments(app_id,id) on delete cascade,
  foreign key (app_id,member_id) references amux.app_member_access(app_id,member_id) on delete cascade
);
create index app_environment_permissions_member on amux.app_environment_permissions(app_id,member_id);

-- Keep history even after an actor, membership or environment disappears.
create table amux.app_environment_permission_audit (
  app_id uuid not null,
  app_environment_id uuid not null,
  member_id uuid not null,
  changed_by uuid not null,
  previous_level text not null,
  new_level text not null,
  binding_revision bigint not null,
  changed_at timestamptz not null default clock_timestamp(),
  primary key(app_environment_id,binding_revision)
);
alter table amux.app_environment_permissions enable row level security;
alter table amux.app_environment_permission_audit enable row level security;
revoke all on amux.app_environment_permissions,amux.app_environment_permission_audit
  from public,anon,authenticated,service_role;
grant select on amux.app_environment_permissions,amux.app_environment_permission_audit to service_role;

-- TeamClu writes membership and the platform grant separately. Between
-- those writes a native grant can outlive a removed member or carry an old
-- level. Require agreement for every non-creator, including delegated owners.
create function amux.environment_member_level(aid uuid,mid uuid,uid uuid)
returns text language sql stable set search_path=pg_catalog as $$
  select g.level from amux.app_member_access m
    join amux.app_grants g on g.app_id=m.app_id and g.principal_user_id=uid
      and (g.legacy_member_id is null or g.legacy_member_id=m.member_id)
      and g.level=amux.app_grant_level(m.permission_level)
    where m.app_id=aid and m.member_id=mid
$$;
revoke all on function amux.environment_member_level(uuid,uuid,uuid) from public,anon,authenticated,service_role;

-- Resolve only live actors in the app's team. An explicit actor override
-- takes priority, including none. Otherwise combine direct rights with
-- the owner's *environment* rights over the existing one-hop delegation.
create function amux.effective_environment_role(p_actor_id uuid,p_app_id uuid,p_app_environment_id uuid)
returns text language sql stable security definer set search_path=pg_catalog as $$
  with caller as (
    select x.id,x.user_id,x.team_id,a.created_by_user_id
    from amux.apps a join amux.app_environments e on e.app_id=a.id
    join amux.actors x on x.team_id=a.team_id
    where a.id=p_app_id and e.id=p_app_environment_id and x.id=p_actor_id
      and x.user_id is not null and e.lifecycle='active'
      and (exists(select from amux.members m where m.id=x.id and m.status='active')
        or exists(select from amux.agents g where g.id=x.id and g.status='active'))
      and exists(select from amux.app_access_for_user(a.id,x.user_id))
  ), principals as (
    select id,user_id,created_by_user_id,true as direct from caller
    union all
    select o.id,o.user_id,c.created_by_user_id,false
      from caller c join amux.app_delegations d on d.delegate_user_id=c.user_id
      join amux.actors o on o.user_id=d.principal_user_id and o.team_id=c.team_id
      join amux.members m on m.id=o.id and m.status='active'
      where d.source_agent_id is null or d.source_agent_id=c.id
  ), levels as (
    select p.id,p.direct,case when p.user_id=p.created_by_user_id then 'admin'
      else amux.environment_member_level(p_app_id,p.id,p.user_id) end as base
    from principals p
  ), roles as (
    select p.direct,ep.level is not null as overridden,
      case when p.base is null then 'none' else coalesce(ep.level,p.base) end as role
    from levels p
    left join amux.app_environment_permissions ep on ep.app_id=p_app_id
      and ep.app_environment_id=p_app_environment_id and ep.member_id=p.id
  )
  select coalesce(max(role) filter(where direct and overridden),
    (array['none','read','write','admin'])[max(array_position(array['none','read','write','admin'],role))],
    'none') from roles
$$;
revoke all on function amux.effective_environment_role(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function amux.effective_environment_role(uuid,uuid,uuid) to service_role;

-- Keep the existing caller_apps policy. Narrow multi-environment reads
-- without granting callers an oracle for another actor's permissions.
create function amux.caller_environment_visible(p_app_id uuid,p_app_environment_id uuid)
returns boolean language sql stable security definer set search_path=pg_catalog as $$
  select exists(select from amux.apps a
    join amux.app_environments e on e.app_id=a.id and e.id=p_app_environment_id
    where a.id=p_app_id and exists(select from amux.caller_app_access(a.id)) and (
    a.multi_environment_enabled_at is null or exists(
      select from amux.actors x where x.team_id=a.team_id and x.user_id=auth.uid()
        and amux.effective_environment_role(x.id,a.id,p_app_environment_id)<>'none')))
$$;
revoke all on function amux.caller_environment_visible(uuid,uuid) from public,anon;
grant execute on function amux.caller_environment_visible(uuid,uuid) to authenticated;
create policy environments_require_effective_role on amux.app_environments as restrictive
  for select to authenticated using (amux.caller_environment_visible(app_id,id));

-- The FC service authenticates p_caller_user_id and gates pilot IDs.
-- Management authority always comes from a direct application grant.
create function amux.set_app_environment_permission(p_caller_user_id uuid,p_app_id uuid,
  p_app_environment_id uuid,p_member_id uuid,p_level text,p_expected_revision bigint)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  a amux.apps;
  e amux.app_environments;
  actor uuid;
  prior text;
  access record;
begin
  if p_level is null or p_level not in ('inherit','none','read','write','admin') then
    raise exception 'invalid_level' using errcode='PT400';
  end if;
  select * into a from amux.apps where id=p_app_id and multi_environment_enabled_at is not null for update;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  perform from amux.app_environment_migrations where app_id=a.id and phase='active' for share;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  select * into e from amux.app_environments
    where app_id=a.id and id=p_app_environment_id and lifecycle='active' for update;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  select x.id into actor from amux.actors x where x.user_id=p_caller_user_id and x.team_id=a.team_id
    and (exists(select from amux.members m where m.id=x.id and m.status='active' for share)
      or exists(select from amux.agents g where g.id=x.id and g.status='active' for share))
    for share;
  select * into access from amux.app_access_for_user(a.id,p_caller_user_id);
  if actor is null or not found then raise exception 'not_found' using errcode='PT404'; end if;
  if access.level<>'admin' or access.delegated or (not access.is_creator and
      amux.environment_member_level(a.id,actor,p_caller_user_id) is distinct from 'admin') then
    if amux.effective_environment_role(actor,a.id,e.id)='none' then
      raise exception 'not_found' using errcode='PT404';
    end if;
    raise exception 'forbidden' using errcode='PT403';
  end if;
  perform from amux.app_member_access m join amux.actors x on x.id=m.member_id
    where m.app_id=a.id and m.member_id=p_member_id and x.team_id=a.team_id and x.user_id is not null
    and (x.user_id=a.created_by_user_id or amux.environment_member_level(a.id,x.id,x.user_id) is not null)
    and (exists(select from amux.members u where u.id=x.id and u.status='active' for share)
      or exists(select from amux.agents g where g.id=x.id and g.status='active' for share))
    for share;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  if e.frozen or e.binding_revision is distinct from p_expected_revision
    or (select frozen from amux.app_environment_cutovers where app_id=a.id order by generation desc limit 1 for share)
    or exists(select from amux.app_lifecycle_operations where app_id=a.id and kind='delete' and status<>'succeeded')
    then raise exception 'environment_conflict' using errcode='PT409'; end if;
  select level into prior from amux.app_environment_permissions
    where app_id=a.id and app_environment_id=e.id and member_id=p_member_id;
  prior:=coalesce(prior,'inherit');
  if p_level<>prior then
    if p_level='inherit' then
      delete from amux.app_environment_permissions where app_id=a.id and app_environment_id=e.id and member_id=p_member_id;
    else
      insert into amux.app_environment_permissions(app_id,app_environment_id,member_id,level)
        values(a.id,e.id,p_member_id,p_level)
        on conflict(app_id,app_environment_id,member_id) do update set level=excluded.level;
    end if;
    update amux.app_environments set binding_revision=binding_revision+1 where id=e.id
      returning binding_revision into e.binding_revision;
    insert into amux.app_environment_permission_audit
      (app_id,app_environment_id,member_id,changed_by,previous_level,new_level,binding_revision)
      values(a.id,e.id,p_member_id,actor,prior,p_level,e.binding_revision);
  end if;
  return jsonb_build_object('bindingRevision',e.binding_revision::text);
end $$;
revoke all on function amux.set_app_environment_permission(uuid,uuid,uuid,uuid,text,bigint) from public,anon,authenticated;
grant execute on function amux.set_app_environment_permission(uuid,uuid,uuid,uuid,text,bigint) to service_role;
