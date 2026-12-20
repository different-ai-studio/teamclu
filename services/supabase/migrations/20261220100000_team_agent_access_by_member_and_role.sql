-- Team agent access by member and by org role (#2583).
-- Design: docs/specs/2026-12-18-team-agent-access-by-member-and-role-design.md
--
-- A team agent (visibility = 'team') is either usable by the whole team
-- (use_policy = 'everyone', the default every existing agent gets) or only by
-- the members and org roles granted on it (use_policy = 'restricted').
-- amux.effective_agent_permission is the one judgment; check_agent_permission,
-- can_prompt_agent, list_connected_agents and list_agent_admin_member_actor_ids
-- all read it.
--
-- Personal agents are out of scope and keep their rules: only the owner (and
-- the agent itself) gets a level from the judgment, exactly as
-- check_agent_permission answered before, list_connected_agents still lists a
-- personal agent to its explicit grantees, and agents_not_permitted never
-- names a personal agent, so nothing new blocks a message or a seat on one.

-- ── Column ──────────────────────────────────────────────────────────────────

alter table amux.agents
  add column if not exists use_policy text not null default 'everyone';

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'amux.agents'::regclass and conname = 'agents_use_policy_check'
  ) then
    alter table amux.agents
      add constraint agents_use_policy_check check (use_policy in ('everyone', 'restricted'));
  end if;
end $$;

comment on column amux.agents.use_policy is
  'Who may use a team agent: everyone in the team, or only the members and org roles granted in agent_member_access / agent_role_access. Ignored while visibility = personal, and kept so sharing the agent again restores the rule.';

-- agents_self_update lets an agent's own token write its row, and the table
-- grant covers every column, so without this an agent (or whatever drives its
-- token) could open itself to everyone. set_agent_access_policy runs as the
-- function owner, which is why current_user tells the two apart.
create or replace function amux.guard_agent_use_policy()
returns trigger
language plpgsql
set search_path to 'public', 'amux'
as $$
begin
  if new.use_policy is distinct from old.use_policy
     and current_user in ('authenticated', 'anon') then
    raise exception 'use_policy is changed through set_agent_access_policy'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists agents_use_policy_guard on amux.agents;
create trigger agents_use_policy_guard
  before update of use_policy on amux.agents
  for each row execute function amux.guard_agent_use_policy();

-- ── Role grants ─────────────────────────────────────────────────────────────

create table if not exists amux.agent_role_access (
  agent_id         uuid not null references amux.agents(id) on delete cascade,
  role_id          uuid not null references public.roles(id) on delete restrict,
  permission_level text not null
    constraint agent_role_access_permission_level_check check (permission_level in ('prompt', 'admin')),
  granted_by       uuid references amux.actors(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint agent_role_access_pkey primary key (agent_id, role_id)
);

create index if not exists idx_agent_role_access_role on amux.agent_role_access (role_id);

comment on table amux.agent_role_access is
  'Org roles granted use (prompt) or management (admin) of a team agent. Read when judging, never expanded into member rows. RLS with no client policy: reads and writes go through the SECURITY DEFINER RPCs.';

alter table amux.agent_role_access enable row level security;
alter table only amux.agent_role_access force row level security;

-- FORCE applies to the table owner too, and the RPCs below run as that owner.
-- supabase_admin and postgres bypass RLS, but not every environment's
-- migration role does, so the owner gets an explicit policy. CURRENT_USER
-- resolves to the role applying this file, which is the role that owns the
-- table and the functions.
drop policy if exists agent_role_access_definer_owner on amux.agent_role_access;
create policy agent_role_access_definer_owner on amux.agent_role_access
  for all to current_user using (true) with check (true);

revoke all on table amux.agent_role_access from public, anon, authenticated;
grant select, insert, update, delete on table amux.agent_role_access to service_role;

create or replace function amux.enforce_agent_role_access_org()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'amux'
as $$
declare
  v_team_org uuid;
  v_role_org uuid;
begin
  select t.oid into v_team_org
    from amux.actors a
    join amux.teams t on t.id = a.team_id
   where a.id = new.agent_id;
  select r.org_id into v_role_org from public.roles r where r.id = new.role_id;
  if v_team_org is null or v_role_org is distinct from v_team_org then
    raise exception 'agent_role_access.role_id must belong to the agent''s organization'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

revoke all on function amux.enforce_agent_role_access_org() from public, anon, authenticated;

drop trigger if exists enforce_agent_role_access_org on amux.agent_role_access;
create trigger enforce_agent_role_access_org
  before insert or update on amux.agent_role_access
  for each row execute function amux.enforce_agent_role_access_org();

drop trigger if exists set_agent_role_access_updated_at on amux.agent_role_access;
create trigger set_agent_role_access_updated_at
  before update on amux.agent_role_access
  for each row execute function amux.bump_updated_at();

-- ── Judgment ────────────────────────────────────────────────────────────────

-- Org roles a user holds right now. A binding counts only while it is active,
-- unexpired, undeleted and org-wide (store_id is the legacy document-ACL
-- distinction), and only for an active role of that same org.
create or replace function amux.live_org_role_ids(p_user_id uuid, p_org_id uuid)
returns setof uuid
language sql
stable
security definer
set search_path to 'public', 'amux'
as $$
  select ru.role_id
    from amux.org_roles_users ru
    join public.roles r on r.id = ru.role_id
   where ru.user_id = p_user_id
     and ru.org_id = p_org_id
     and ru.status = 'active'
     and ru.deleted_at is null
     and ru.store_id is null
     and (ru.expires_at is null or ru.expires_at > now())
     and r.org_id = p_org_id
     and r.status = 'active'
$$;

revoke all on function amux.live_org_role_ids(uuid, uuid) from public, anon, authenticated;
grant execute on function amux.live_org_role_ids(uuid, uuid) to service_role;

-- 'admin' | 'prompt' | null for p_actor_id on p_agent_id. Reads only its
-- arguments, never auth.uid(), so a daemon asking about a sender gets the
-- answer the sender would get.
create or replace function amux.effective_agent_permission(p_agent_id uuid, p_actor_id uuid)
returns text
language plpgsql
stable
security definer
set search_path to 'public', 'amux', 'auth'
as $$
declare
  v_agent_team uuid;
  v_agent_org uuid;
  v_visibility text;
  v_use_policy text;
  v_agent_owner uuid;
  v_member uuid := p_actor_id;
  v_member_type text;
  v_member_team uuid;
  v_member_user uuid;
  v_rank int := 0;
begin
  if p_agent_id is null or p_actor_id is null then
    return null;
  end if;

  select a.team_id, t.oid, ag.visibility, ag.use_policy, ag.owner_member_id
    into v_agent_team, v_agent_org, v_visibility, v_use_policy, v_agent_owner
    from amux.agents ag
    join amux.actors a on a.id = ag.id
    join amux.teams t on t.id = a.team_id
   where ag.id = p_agent_id;
  if not found then
    return null;
  end if;

  if p_actor_id = p_agent_id or p_actor_id = v_agent_owner then
    return 'admin';
  end if;

  select a.actor_type, a.team_id, a.user_id
    into v_member_type, v_member_team, v_member_user
    from amux.actors a
   where a.id = p_actor_id;
  if not found then
    return null;
  end if;

  -- Another agent speaks for its owner, so nobody reaches a restricted agent
  -- through an agent of their own.
  if v_member_type = 'agent' then
    select ag.owner_member_id into v_member from amux.agents ag where ag.id = p_actor_id;
    if v_member is null then
      return null;
    end if;
    if v_member = v_agent_owner then
      return 'admin';
    end if;
    select a.actor_type, a.team_id, a.user_id
      into v_member_type, v_member_team, v_member_user
      from amux.actors a
     where a.id = v_member;
    if not found then
      return null;
    end if;
  end if;

  if v_member_type is distinct from 'member' or v_member_team is distinct from v_agent_team then
    return null;
  end if;
  if exists (select 1 from amux.members m where m.id = v_member and m.status = 'disabled') then
    return null;
  end if;
  if v_visibility is distinct from 'team' then
    return null;
  end if;

  select coalesce(max(case ama.permission_level when 'admin' then 2 when 'prompt' then 1 else 0 end), 0)
    into v_rank
    from amux.agent_member_access ama
   where ama.agent_id = p_agent_id
     and ama.member_id = v_member;

  if v_rank < 2 and v_member_user is not null and v_agent_org is not null then
    select greatest(v_rank, coalesce(max(case ara.permission_level when 'admin' then 2 when 'prompt' then 1 else 0 end), 0))
      into v_rank
      from amux.agent_role_access ara
     where ara.agent_id = p_agent_id
       and ara.role_id in (select amux.live_org_role_ids(v_member_user, v_agent_org));

    if v_rank < 1 and exists (
      select 1
        from public.roles r
       where r.id in (select amux.live_org_role_ids(v_member_user, v_agent_org))
         and r.code = 'owner'
    ) then
      v_rank := 1;
    end if;
  end if;

  if v_rank < 1 and v_use_policy = 'everyone' then
    v_rank := 1;
  end if;

  return case v_rank when 2 then 'admin' when 1 then 'prompt' else null end;
end;
$$;

-- Callers go through check_agent_permission / agents_not_permitted, which
-- decide who may ask.
revoke all on function amux.effective_agent_permission(uuid, uuid) from public, anon, authenticated;
grant execute on function amux.effective_agent_permission(uuid, uuid) to service_role;

-- Who may read and rewrite an agent's rules: its owner, a member holding admin
-- on it (directly or through a role), or an org owner/admin. Only member
-- actors manage; an agent cannot widen its own audience. A personal agent
-- stays its owner's alone.
create or replace function amux.can_manage_agent_access(p_agent_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path to 'public', 'amux', 'auth'
as $$
declare
  v_team uuid;
  v_org uuid;
  v_owner uuid;
  v_visibility text;
  v_caller uuid;
  v_caller_type text;
begin
  select a.team_id, t.oid, ag.owner_member_id, ag.visibility
    into v_team, v_org, v_owner, v_visibility
    from amux.agents ag
    join amux.actors a on a.id = ag.id
    join amux.teams t on t.id = a.team_id
   where ag.id = p_agent_id;
  if not found or auth.uid() is null then
    return false;
  end if;

  select a.id, a.actor_type into v_caller, v_caller_type
    from amux.actors a
   where a.user_id = auth.uid() and a.team_id = v_team
   order by (a.actor_type = 'member') desc, a.created_at
   limit 1;
  if v_caller is null or v_caller_type <> 'member' then
    return false;
  end if;
  if v_caller = v_owner then
    return true;
  end if;
  if v_visibility is distinct from 'team' then
    return false;
  end if;
  if amux.effective_agent_permission(p_agent_id, v_caller) = 'admin' then
    return true;
  end if;
  return v_org is not null and exists (
    select 1
      from public.roles r
     where r.id in (select amux.live_org_role_ids(auth.uid(), v_org))
       and r.code in ('owner', 'admin')
  );
end;
$$;

revoke all on function amux.can_manage_agent_access(uuid) from public, anon;
grant execute on function amux.can_manage_agent_access(uuid) to authenticated, service_role;

-- Whether the caller may learn p_actor_id's level on p_agent_id. Answering
-- anyone would let a member rebuild the rule set by asking about each
-- teammate, which only managers may read. Asking is open to: the actor about
-- themselves, the owner about their own agent, any agent token of the team
-- (a daemon judges its senders and relays gateway messages for others), the
-- agent's managers, and the service role or a direct database session.
create or replace function amux.may_read_agent_permission(p_agent_id uuid, p_actor_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path to 'public', 'amux', 'auth'
as $$
declare
  v_team uuid;
  v_caller uuid;
  v_caller_type text;
begin
  if coalesce(current_setting('role', true), 'none') not in ('authenticated', 'anon') then
    return true;
  end if;
  select a.team_id into v_team from amux.actors a where a.id = p_agent_id;
  if v_team is null or auth.uid() is null then
    return false;
  end if;
  select a.id, a.actor_type into v_caller, v_caller_type
    from amux.actors a
   where a.user_id = auth.uid() and a.team_id = v_team
   order by (a.actor_type = 'member') desc, a.created_at
   limit 1;
  if v_caller is null then
    return false;
  end if;
  if v_caller = p_actor_id or v_caller_type = 'agent' then
    return true;
  end if;
  if exists (select 1 from amux.agents ag where ag.id = p_actor_id and ag.owner_member_id = v_caller) then
    return true;
  end if;
  return amux.can_manage_agent_access(p_agent_id);
end;
$$;

revoke all on function amux.may_read_agent_permission(uuid, uuid) from public, anon, authenticated;
grant execute on function amux.may_read_agent_permission(uuid, uuid) to service_role;

-- The team agents among p_agent_ids that p_actor_id may not use. Ids that are
-- not team agents of the sender's team (members, externals, personal agents,
-- other teams' agents) are never returned, and a channel's external sender is
-- not judged at all: channel config decides for them.
create or replace function amux.agents_not_permitted(p_actor_id uuid, p_agent_ids uuid[])
returns uuid[]
language plpgsql
stable
security definer
set search_path to 'public', 'amux', 'auth'
as $$
declare
  v_team uuid;
  v_type text;
  v_ids uuid[];
begin
  select s.team_id, s.actor_type into v_team, v_type from amux.actors s where s.id = p_actor_id;
  if v_team is null or v_type = 'external' then
    return '{}'::uuid[];
  end if;

  select coalesce(array_agg(ag.id order by ag.id), '{}'::uuid[])
    into v_ids
    from amux.agents ag
    join amux.actors a on a.id = ag.id
   where ag.id = any(coalesce(p_agent_ids, '{}'::uuid[]))
     and a.team_id = v_team
     and ag.visibility = 'team';

  if exists (select 1 from unnest(v_ids) id where not amux.may_read_agent_permission(id, p_actor_id)) then
    raise exception 'cannot check agent permissions for another actor' using errcode = '42501';
  end if;

  return coalesce((
    select array_agg(id order by id)
      from unnest(v_ids) id
     where coalesce(amux.effective_agent_permission(id, p_actor_id), '') not in ('prompt', 'admin')
  ), '{}'::uuid[]);
end;
$$;

revoke all on function amux.agents_not_permitted(uuid, uuid[]) from public, anon;
grant execute on function amux.agents_not_permitted(uuid, uuid[]) to authenticated, service_role;

-- ── Existing functions read the judgment ────────────────────────────────────

-- Callers who may not ask (see may_read_agent_permission) get null.
create or replace function amux.check_agent_permission(p_agent_id uuid, p_actor_id uuid)
returns text
language sql
stable
security definer
set search_path to 'public'
as $$
  select case
           when amux.may_read_agent_permission(p_agent_id, p_actor_id)
             then amux.effective_agent_permission(p_agent_id, p_actor_id)
         end;
$$;

create or replace function amux.can_prompt_agent(target_agent_id uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'auth'
as $$
  select coalesce((
    select amux.effective_agent_permission(target_agent_id, amux.current_actor_id_for_team(a.team_id))
             in ('prompt', 'admin')
      from amux.actors a
     where a.id = target_agent_id
  ), false);
$$;

-- The return type grows a can_manage column, which CREATE OR REPLACE cannot do.
drop function if exists amux.list_connected_agents(uuid);

-- A restricted team agent is listed only to callers who may use it (or own
-- it), so every picker built on this list leaves it out. A team agent open to
-- everyone keeps its old shape: listed to anyone. Personal agents keep their
-- old predicate and level: owner or an explicit grantee.
create function amux.list_connected_agents(p_team_id uuid)
returns table(
  agent_id uuid,
  display_name text,
  agent_types jsonb,
  default_agent_type text,
  permission_level text,
  visibility text,
  is_owner boolean,
  device_id text,
  last_active_at timestamp with time zone,
  can_manage boolean
)
language sql
stable
security definer
set search_path to 'public', 'auth'
as $$
  with me as (
    select amux.current_actor_id_for_team(p_team_id) as actor_id,
           amux.is_team_member(p_team_id) as is_member
  )
  select
    ag.id as agent_id,
    a.display_name,
    ag.agent_types,
    ag.default_agent_type,
    case
      when ag.visibility = 'team' then eff.level
      else coalesce(ama.permission_level, case when me.is_member then 'view' end)
    end as permission_level,
    ag.visibility,
    ag.owner_member_id = me.actor_id as is_owner,
    ag.device_id,
    a.last_active_at,
    amux.can_manage_agent_access(ag.id) as can_manage
  from amux.agents ag
  join amux.actors a on a.id = ag.id
  cross join me
  left join amux.agent_member_access ama
    on ama.agent_id = ag.id
   and ama.member_id = me.actor_id
  left join lateral (
    select amux.effective_agent_permission(ag.id, me.actor_id) as level
  ) eff on true
  where a.team_id = p_team_id
    and ag.status = 'active'
    and (
      ag.owner_member_id = me.actor_id
      or (ag.visibility = 'team' and (ag.use_policy = 'everyone' or eff.level is not null))
      or (ag.visibility <> 'team' and ama.member_id is not null)
    )
$$;

revoke all on function amux.list_connected_agents(uuid) from public;
grant execute on function amux.list_connected_agents(uuid) to anon, authenticated, service_role;

-- Gateway sessions seat the agent's managers. Role-granted admins are expanded
-- to the members holding the role at read time.
create or replace function amux.list_agent_admin_member_actor_ids(p_agent_actor_id uuid)
returns table(member_actor_id uuid)
language sql
stable
security definer
set search_path to 'public', 'app'
as $$
  with target as (
    select ag.id, ag.visibility, a.team_id, t.oid as org_id
      from amux.agents ag
      join amux.actors a on a.id = ag.id
      join amux.teams t on t.id = a.team_id
     where ag.id = p_agent_actor_id
       and (
         p_agent_actor_id = amux.current_actor_for_agent(p_agent_actor_id)
         or ag.owner_member_id = amux.current_actor_for_agent(p_agent_actor_id)
       )
  ),
  explicit as (
    select ama.member_id, ama.created_at
      from amux.agent_member_access ama
      join target on target.id = ama.agent_id
     where ama.permission_level = 'admin'
  ),
  by_role as (
    select m.id as member_id, min(ara.created_at) as created_at
      from target
      join amux.agent_role_access ara
        on ara.agent_id = target.id and ara.permission_level = 'admin'
      join amux.actors m
        on m.team_id = target.team_id and m.actor_type = 'member' and m.user_id is not null
     where target.visibility = 'team'
       and target.org_id is not null
       and ara.role_id in (select amux.live_org_role_ids(m.user_id, target.org_id))
       and not exists (select 1 from amux.members mm where mm.id = m.id and mm.status = 'disabled')
       and not exists (select 1 from explicit e where e.member_id = m.id)
     group by m.id
  )
  select member_id
    from (
      select member_id, created_at, 0 as source from explicit
      union all
      select member_id, created_at, 1 as source from by_role
    ) admins
   order by source, created_at, member_id;
$$;

-- Turning a team agent personal keeps its rules: the judgment ignores them
-- while the agent is personal, and sharing it again restores them unchanged.
create or replace function amux.make_agent_personal(p_agent_id uuid)
returns void
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth', 'app'
as $$
declare
  v_owner uuid;
begin
  select owner_member_id into v_owner
    from amux.agents
   where id = p_agent_id;

  if v_owner is null or v_owner <> amux.current_actor_for_agent(p_agent_id) then
    raise exception 'only agent owner can make agent personal'
      using errcode = '42501';
  end if;

  update amux.agents
     set visibility = 'personal',
         updated_at = now()
   where id = p_agent_id;

  insert into amux.agent_member_access (agent_id, member_id, permission_level, granted_by_member_id)
  values (p_agent_id, v_owner, 'admin', v_owner)
  on conflict (agent_id, member_id) do update
    set permission_level = 'admin',
        granted_by_member_id = excluded.granted_by_member_id,
        updated_at = now();
end;
$$;

-- ── Access-policy RPCs ──────────────────────────────────────────────────────
--
-- Errors map to HTTP in the Cloud API: P0002 → 404, 42501 → 403,
-- 22023 → 400, 55000 → 409.

-- The agent's team and the caller's member actor in it. An agent outside the
-- caller's teams is not found rather than forbidden.
create or replace function amux.agent_access_caller(p_agent_id uuid, out team_id uuid, out caller_id uuid)
language plpgsql
stable
security definer
set search_path to 'public', 'amux', 'auth'
as $$
begin
  select a.team_id into team_id
    from amux.agents ag
    join amux.actors a on a.id = ag.id
   where ag.id = p_agent_id;
  if team_id is null then
    raise exception 'agent not found' using errcode = 'P0002';
  end if;
  select a.id into caller_id
    from amux.actors a
   where a.user_id = auth.uid() and a.team_id = agent_access_caller.team_id
   order by (a.actor_type = 'member') desc, a.created_at
   limit 1;
  if caller_id is null then
    raise exception 'agent not found' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function amux.agent_access_caller(uuid) from public, anon, authenticated;

create or replace function amux.get_agent_access_policy(p_agent_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'amux', 'auth'
as $$
declare
  v_result jsonb;
begin
  perform amux.agent_access_caller(p_agent_id);
  if not amux.can_manage_agent_access(p_agent_id) then
    raise exception 'only the agent owner or its managers can read its access rules'
      using errcode = '42501';
  end if;

  select jsonb_build_object(
    'agentId', ag.id,
    'visibility', ag.visibility,
    'mode', ag.use_policy,
    'owner', jsonb_build_object('actorId', ag.owner_member_id, 'displayName', owner_actor.display_name),
    'members', coalesce((
      select jsonb_agg(
               jsonb_build_object('actorId', ama.member_id, 'displayName', m.display_name, 'level', ama.permission_level)
               order by m.display_name, ama.member_id)
        from amux.agent_member_access ama
        join amux.actors m on m.id = ama.member_id
       where ama.agent_id = ag.id
         and ama.member_id <> ag.owner_member_id
         and ama.permission_level in ('prompt', 'admin')
    ), '[]'::jsonb),
    'roles', coalesce((
      select jsonb_agg(
               jsonb_build_object('roleId', r.id, 'code', r.code, 'name', r.name, 'status', r.status, 'level', ara.permission_level)
               order by r.sort, r.name, r.id)
        from amux.agent_role_access ara
        join public.roles r on r.id = ara.role_id
       where ara.agent_id = ag.id
    ), '[]'::jsonb),
    'canEdit', true
  )
    into v_result
    from amux.agents ag
    left join amux.actors owner_actor on owner_actor.id = ag.owner_member_id
   where ag.id = p_agent_id;

  return v_result;
end;
$$;

revoke all on function amux.get_agent_access_policy(uuid) from public, anon;
grant execute on function amux.get_agent_access_policy(uuid) to authenticated, service_role;

-- Replaces the whole rule set in one transaction. The owner's own admin row is
-- always written back, whatever the request says about it.
create or replace function amux.set_agent_access_policy(
  p_agent_id uuid,
  p_mode text,
  p_members jsonb default '[]'::jsonb,
  p_roles jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'amux', 'auth'
as $$
declare
  v_team uuid;
  v_caller uuid;
  v_grantor uuid;
  v_org uuid;
  v_owner uuid;
  v_visibility text;
  v_members jsonb := coalesce(p_members, '[]'::jsonb);
  v_roles jsonb := coalesce(p_roles, '[]'::jsonb);
  v_entry jsonb;
  v_level text;
  v_member uuid;
  v_role uuid;
  v_role_code text;
  v_role_org uuid;
  v_role_status text;
begin
  if p_mode is null or p_mode not in ('everyone', 'restricted') then
    raise exception 'mode must be everyone or restricted' using errcode = '22023';
  end if;
  if jsonb_typeof(v_members) <> 'array' or jsonb_typeof(v_roles) <> 'array' then
    raise exception 'members and roles must be arrays' using errcode = '22023';
  end if;

  select c.team_id, c.caller_id into v_team, v_caller from amux.agent_access_caller(p_agent_id) c;

  select ag.owner_member_id, ag.visibility, t.oid
    into v_owner, v_visibility, v_org
    from amux.agents ag
    join amux.actors a on a.id = ag.id
    join amux.teams t on t.id = a.team_id
   where ag.id = p_agent_id
   for update of ag;

  if not amux.can_manage_agent_access(p_agent_id) then
    raise exception 'only the agent owner or its managers can change its access rules'
      using errcode = '42501';
  end if;
  if v_visibility is distinct from 'team' and p_mode = 'restricted' then
    raise exception 'a personal agent cannot be restricted; share it with the team first'
      using errcode = '55000';
  end if;

  for v_entry in select value from jsonb_array_elements(v_members) loop
    if jsonb_typeof(v_entry) <> 'object' then
      raise exception 'each member must be an object' using errcode = '22023';
    end if;
    v_level := v_entry->>'level';
    if v_level is null or v_level not in ('prompt', 'admin') then
      raise exception 'member level must be prompt or admin' using errcode = '22023';
    end if;
    begin
      v_member := (v_entry->>'actorId')::uuid;
    exception when invalid_text_representation then
      raise exception 'member actorId must be a uuid' using errcode = '22023';
    end;
    if v_member is null or not exists (
      select 1
        from amux.actors a
        join amux.members m on m.id = a.id
       where a.id = v_member and a.team_id = v_team and a.actor_type = 'member'
    ) then
      raise exception 'member % is not a member of this team', v_member using errcode = '22023';
    end if;
  end loop;

  for v_entry in select value from jsonb_array_elements(v_roles) loop
    if jsonb_typeof(v_entry) <> 'object' then
      raise exception 'each role must be an object' using errcode = '22023';
    end if;
    v_level := v_entry->>'level';
    if v_level is null or v_level not in ('prompt', 'admin') then
      raise exception 'role level must be prompt or admin' using errcode = '22023';
    end if;
    begin
      v_role := (v_entry->>'roleId')::uuid;
    exception when invalid_text_representation then
      raise exception 'roleId must be a uuid' using errcode = '22023';
    end;
    select r.code, r.org_id, r.status into v_role_code, v_role_org, v_role_status
      from public.roles r
     where r.id = v_role;
    if not found or v_org is null or v_role_org is distinct from v_org then
      raise exception 'role % does not belong to this organization', v_role using errcode = '22023';
    end if;
    if v_role_status <> 'active' then
      raise exception 'role % is inactive', v_role using errcode = '22023';
    end if;
    if v_role_code in ('owner', 'member') then
      raise exception 'the % role cannot be granted on an agent', v_role_code using errcode = '22023';
    end if;
  end loop;

  select m.id into v_grantor from amux.members m where m.id = v_caller;

  update amux.agents
     set use_policy = p_mode,
         updated_at = now()
   where id = p_agent_id;

  delete from amux.agent_member_access
   where agent_id = p_agent_id
     and member_id <> v_owner;

  -- A member or role listed twice keeps its higher level.
  insert into amux.agent_member_access (agent_id, member_id, permission_level, granted_by_member_id)
  select p_agent_id, (e->>'actorId')::uuid,
         case max(case e->>'level' when 'admin' then 2 else 1 end) when 2 then 'admin' else 'prompt' end,
         v_grantor
    from jsonb_array_elements(v_members) e
   where (e->>'actorId')::uuid <> v_owner
   group by (e->>'actorId')::uuid;

  insert into amux.agent_member_access (agent_id, member_id, permission_level, granted_by_member_id)
  values (p_agent_id, v_owner, 'admin', v_owner)
  on conflict (agent_id, member_id) do update
    set permission_level = 'admin';

  delete from amux.agent_role_access where agent_id = p_agent_id;

  insert into amux.agent_role_access (agent_id, role_id, permission_level, granted_by)
  select p_agent_id, (e->>'roleId')::uuid,
         case max(case e->>'level' when 'admin' then 2 else 1 end) when 2 then 'admin' else 'prompt' end,
         v_caller
    from jsonb_array_elements(v_roles) e
   group by (e->>'roleId')::uuid;

  return amux.get_agent_access_policy(p_agent_id);
end;
$$;

revoke all on function amux.set_agent_access_policy(uuid, text, jsonb, jsonb) from public, anon;
grant execute on function amux.set_agent_access_policy(uuid, text, jsonb, jsonb) to authenticated, service_role;

-- ── Legacy per-member endpoints ─────────────────────────────────────────────
--
-- GET/POST/DELETE /v1/agents/{id}/access and DELETE /v1/actors/access/{id}
-- stay for old clients and share the manager check above. They still accept
-- 'view', which the judgment treats as no use.

create or replace function amux.list_agent_member_access(p_agent_id uuid)
returns table(
  id uuid,
  agent_id uuid,
  member_id uuid,
  permission_level text,
  granted_by_member_id uuid,
  created_at timestamp with time zone,
  updated_at timestamp with time zone
)
language plpgsql
stable
security definer
set search_path to 'public', 'amux', 'auth'
as $$
declare
  v_caller uuid;
  v_manager boolean;
begin
  select c.caller_id into v_caller from amux.agent_access_caller(p_agent_id) c;
  v_manager := amux.can_manage_agent_access(p_agent_id);
  return query
    select ama.id, ama.agent_id, ama.member_id, ama.permission_level,
           ama.granted_by_member_id, ama.created_at, ama.updated_at
      from amux.agent_member_access ama
     where ama.agent_id = p_agent_id
       and (v_manager or ama.member_id = v_caller)
     order by ama.permission_level, ama.created_at;
end;
$$;

revoke all on function amux.list_agent_member_access(uuid) from public, anon;
grant execute on function amux.list_agent_member_access(uuid) to authenticated, service_role;

create or replace function amux.grant_agent_member_access(
  p_agent_id uuid,
  p_member_id uuid,
  p_permission_level text
)
returns table(
  id uuid,
  agent_id uuid,
  member_id uuid,
  permission_level text,
  granted_by_member_id uuid,
  created_at timestamp with time zone,
  updated_at timestamp with time zone
)
language plpgsql
security definer
set search_path to 'public', 'amux', 'auth'
as $$
declare
  v_team uuid;
  v_caller uuid;
  v_owner uuid;
  v_level text := p_permission_level;
begin
  select c.team_id, c.caller_id into v_team, v_caller from amux.agent_access_caller(p_agent_id) c;
  if not amux.can_manage_agent_access(p_agent_id) then
    raise exception 'only the agent owner or its managers can grant access'
      using errcode = '42501';
  end if;
  if v_level is null or v_level not in ('view', 'prompt', 'admin') then
    raise exception 'permission level must be view, prompt or admin' using errcode = '22023';
  end if;
  if p_member_id is null or not exists (
    select 1
      from amux.actors a
      join amux.members m on m.id = a.id
     where a.id = p_member_id and a.team_id = v_team and a.actor_type = 'member'
  ) then
    raise exception 'member is not a member of this team' using errcode = '22023';
  end if;

  select ag.owner_member_id into v_owner from amux.agents ag where ag.id = p_agent_id;
  if p_member_id = v_owner then
    v_level := 'admin';
  end if;

  return query
    insert into amux.agent_member_access as ama (agent_id, member_id, permission_level, granted_by_member_id)
    values (p_agent_id, p_member_id, v_level, (select m.id from amux.members m where m.id = v_caller))
    on conflict on constraint agent_member_access_agent_id_member_id_key do update
      set permission_level = excluded.permission_level,
          granted_by_member_id = excluded.granted_by_member_id
    returning ama.id, ama.agent_id, ama.member_id, ama.permission_level,
              ama.granted_by_member_id, ama.created_at, ama.updated_at;
end;
$$;

revoke all on function amux.grant_agent_member_access(uuid, uuid, text) from public, anon;
grant execute on function amux.grant_agent_member_access(uuid, uuid, text) to authenticated, service_role;

create or replace function amux.revoke_agent_member_access(p_agent_id uuid, p_member_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public', 'amux', 'auth'
as $$
begin
  perform amux.agent_access_caller(p_agent_id);
  if not amux.can_manage_agent_access(p_agent_id) then
    raise exception 'only the agent owner or its managers can revoke access'
      using errcode = '42501';
  end if;
  delete from amux.agent_member_access ama
   using amux.agents ag
   where ag.id = ama.agent_id
     and ama.agent_id = p_agent_id
     and ama.member_id = p_member_id
     and ama.member_id <> ag.owner_member_id;
end;
$$;

revoke all on function amux.revoke_agent_member_access(uuid, uuid) from public, anon;
grant execute on function amux.revoke_agent_member_access(uuid, uuid) to authenticated, service_role;

create or replace function amux.revoke_agent_member_access_by_id(p_access_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public', 'amux', 'auth'
as $$
declare
  v_agent uuid;
  v_member uuid;
begin
  select ama.agent_id, ama.member_id into v_agent, v_member
    from amux.agent_member_access ama
   where ama.id = p_access_id;
  if v_agent is null then
    return;
  end if;
  perform amux.revoke_agent_member_access(v_agent, v_member);
end;
$$;

revoke all on function amux.revoke_agent_member_access_by_id(uuid) from public, anon;
grant execute on function amux.revoke_agent_member_access_by_id(uuid) to authenticated, service_role;
