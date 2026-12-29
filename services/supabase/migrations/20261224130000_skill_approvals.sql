-- Skill approvals, phase 1: tables.
-- docs/specs/2026-12-24-skill-approval-phase1-design.md
--
-- Roles stay org-scoped; everything here is team-scoped. Service role only:
-- clients reach these rows through the Cloud API, never PostgREST.
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.
--
-- requester_user_id / decided_by_user_id are auth user ids without an
-- auth.users FK: Hangzhou Dev applies as teamclu_platform_admin, which can
-- reference amux tables but cannot REFERENCES auth.users.

create table amux.approval_connections (
  id                uuid primary key default gen_random_uuid(),
  team_id           uuid not null references amux.teams(id) on delete cascade,
  name              text not null check (char_length(name) between 1 and 80),
  base_url          text not null check (base_url ~ '^https://[^/?#@[:space:]]+(/[^?#[:space:]]*)?$'),
  auth_header       text not null default 'Authorization'
                    check (auth_header ~ '^[A-Za-z0-9-]{1,64}$'),
  secret_ciphertext text not null,
  status            text not null default 'active' check (status in ('active', 'inactive')),
  created_by        uuid references amux.actors(id) on delete set null,
  updated_by        uuid references amux.actors(id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (team_id, name)
);

create table amux.approval_actions (
  id             uuid primary key default gen_random_uuid(),
  team_id        uuid not null references amux.teams(id) on delete cascade,
  code           text not null check (code ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  name           text not null check (char_length(name) between 1 and 80),
  params_schema  jsonb not null check (jsonb_typeof(params_schema) = 'array'),
  connection_id  uuid not null references amux.approval_connections(id) on delete restrict,
  read_request   jsonb not null check (jsonb_typeof(read_request) = 'object'),
  write_request  jsonb not null check (jsonb_typeof(write_request) = 'object'),
  version        integer not null default 1 check (version >= 1),
  status         text not null default 'active' check (status in ('active', 'inactive')),
  created_by     uuid references amux.actors(id) on delete set null,
  updated_by     uuid references amux.actors(id) on delete set null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (team_id, code)
);

create table amux.approval_action_roles (
  action_id   uuid not null references amux.approval_actions(id) on delete cascade,
  role_id     uuid not null references public.roles(id) on delete restrict,
  ability     text not null check (ability in ('submit', 'approve')),
  granted_by  uuid references amux.actors(id) on delete set null,
  created_at  timestamptz not null default now(),
  primary key (action_id, role_id, ability)
);
create index approval_action_roles_role_idx on amux.approval_action_roles (role_id);

create table amux.approval_requests (
  id                   uuid primary key default gen_random_uuid(),
  team_id              uuid not null references amux.teams(id) on delete cascade,
  action_id            uuid not null references amux.approval_actions(id) on delete restrict,
  action_version       integer not null,
  requester_user_id    uuid not null,
  requester_actor_id   uuid references amux.actors(id) on delete set null,
  agent_actor_id       uuid references amux.actors(id) on delete set null,
  session_id           uuid references amux.sessions(id) on delete set null,
  trigger_message_id   uuid references amux.messages(id) on delete set null,
  params               jsonb not null,
  before_values        jsonb not null,
  reason               text not null default '' check (char_length(reason) <= 500),
  status               text not null default 'pending' check (status in (
                         'pending', 'rejected', 'expired', 'stale',
                         'executing', 'succeeded', 'failed', 'unknown')),
  decided_by_user_id   uuid,
  decided_by_actor_id  uuid references amux.actors(id) on delete set null,
  decided_at           timestamptz,
  decision_note        text check (decision_note is null or char_length(decision_note) <= 500),
  execution_started_at timestamptz,
  executed_at          timestamptz,
  result_summary       jsonb,
  expires_at           timestamptz not null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index approval_requests_team_status_idx
  on amux.approval_requests (team_id, status, created_at desc);
create index approval_requests_requester_idx on amux.approval_requests (requester_user_id);

-- A role granted on an action must belong to the org of the action's team.
create or replace function amux.approval_action_roles_same_org()
returns trigger language plpgsql security definer
set search_path to 'public', 'amux' as $$
declare
  v_team_org uuid;
  v_role_org uuid;
begin
  select t.oid into v_team_org
    from amux.approval_actions a join amux.teams t on t.id = a.team_id
   where a.id = new.action_id;
  select r.org_id into v_role_org from public.roles r where r.id = new.role_id;
  if v_team_org is null or v_role_org is distinct from v_team_org then
    raise exception 'role % is not in the org of this action''s team', new.role_id
      using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger approval_action_roles_same_org
  before insert or update on amux.approval_action_roles
  for each row execute function amux.approval_action_roles_same_org();

-- An action may only use a connection of its own team.
create or replace function amux.approval_actions_same_team()
returns trigger language plpgsql security definer
set search_path to 'public', 'amux' as $$
begin
  if not exists (
    select 1 from amux.approval_connections c
     where c.id = new.connection_id and c.team_id = new.team_id
  ) then
    raise exception 'connection % is not in team %', new.connection_id, new.team_id
      using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger approval_actions_same_team
  before insert or update on amux.approval_actions
  for each row execute function amux.approval_actions_same_team();

-- A request may only point at an action of its own team.
create or replace function amux.approval_requests_same_team()
returns trigger language plpgsql security definer
set search_path to 'public', 'amux' as $$
begin
  if not exists (
    select 1 from amux.approval_actions a
     where a.id = new.action_id and a.team_id = new.team_id
  ) then
    raise exception 'action % is not in team %', new.action_id, new.team_id
      using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger approval_requests_same_team
  before insert or update on amux.approval_requests
  for each row execute function amux.approval_requests_same_team();

alter table amux.approval_connections enable row level security;
alter table amux.approval_actions enable row level security;
alter table amux.approval_action_roles enable row level security;
alter table amux.approval_requests enable row level security;
alter table amux.approval_connections force row level security;
alter table amux.approval_actions force row level security;
alter table amux.approval_action_roles force row level security;
alter table amux.approval_requests force row level security;

-- FORCE applies to the table owner too, and the SECURITY DEFINER triggers
-- above run as that owner. supabase_admin and postgres bypass RLS, but not
-- every environment's migration role does, so the owner gets an explicit
-- policy. CURRENT_USER resolves to the role applying this file, which is
-- the role that owns the tables and the functions.
drop policy if exists approval_connections_definer_owner on amux.approval_connections;
create policy approval_connections_definer_owner on amux.approval_connections
  for all to current_user using (true) with check (true);
drop policy if exists approval_actions_definer_owner on amux.approval_actions;
create policy approval_actions_definer_owner on amux.approval_actions
  for all to current_user using (true) with check (true);
drop policy if exists approval_action_roles_definer_owner on amux.approval_action_roles;
create policy approval_action_roles_definer_owner on amux.approval_action_roles
  for all to current_user using (true) with check (true);
drop policy if exists approval_requests_definer_owner on amux.approval_requests;
create policy approval_requests_definer_owner on amux.approval_requests
  for all to current_user using (true) with check (true);

revoke all on amux.approval_connections, amux.approval_actions,
  amux.approval_action_roles, amux.approval_requests from anon, authenticated;
grant all on amux.approval_connections, amux.approval_actions,
  amux.approval_action_roles, amux.approval_requests to service_role;
revoke all on function amux.approval_action_roles_same_org() from public, anon, authenticated;
revoke all on function amux.approval_actions_same_team() from public, anon, authenticated;
revoke all on function amux.approval_requests_same_team() from public, anon, authenticated;
