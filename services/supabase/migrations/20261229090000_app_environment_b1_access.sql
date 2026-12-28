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
  if e.binding_revision is distinct from p_expected_revision
    or exists(select from amux.app_environment_cutovers where app_id=a.id and frozen)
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
