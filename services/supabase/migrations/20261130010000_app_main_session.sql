-- App main session — every app can have an agent session behind it.
--
-- docs/specs/2026-11-29-app-agent-session-design.md (P1).
--
--   amux.messages.kind        gains 'app_action': a visitor's action on an
--                             app page, posted into the app's main session.
--   amux.app_agent_sessions   TeamClu's record of which session is an app's
--                             main session and which agent answers there.
--   amux.app_actions          one row per action: what the page sent, who
--                             sent it, and what the agent answered.
--
-- Everything here is TeamClu layer (2026-11-24 infra-decoupling §2): the app
-- platform never names a session. The gateway hands an action to TeamClu
-- through amux.post_app_action, called with the service role, because a
-- visitor holds an app cookie and no Cloud API token.
--
-- Rollback: drop the functions and the two tables, and put the kind check
-- back to its four values (only after deleting app_action messages).

-- ── 1. message kind ─────────────────────────────────────────────────────────

alter table amux.messages drop constraint if exists messages_kind_check;
alter table amux.messages add constraint messages_kind_check
  check (kind = any (array['text', 'system', 'idea_event', 'agent_reply', 'app_action']));

-- ── 2. app_agent_sessions ───────────────────────────────────────────────────

create table if not exists amux.app_agent_sessions (
  app_id             uuid primary key references amux.apps(id) on delete cascade,
  session_id         uuid not null references amux.sessions(id) on delete cascade,
  agent_actor_id     uuid not null references amux.actors(id),
  enabled            boolean not null default true,
  daily_action_cap   integer not null default 500 check (daily_action_cap between 1 and 100000),
  -- The main session's own worktree on the owner's machine. Meaningful only
  -- there; kept so a second device of the owner can say where it is.
  worktree_path      text,
  created_by_user_id uuid not null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create unique index if not exists app_agent_sessions_session_idx
  on amux.app_agent_sessions (session_id);

comment on table amux.app_agent_sessions is
  'TeamClu: an app''s main session, where visitor actions arrive and the owner''s agent answers. Written through app_agent_enable / app_agent_disable.';

alter table amux.app_agent_sessions enable row level security;
revoke all on amux.app_agent_sessions from anon, authenticated;
grant all on amux.app_agent_sessions to service_role;
grant select on amux.app_agent_sessions to authenticated;

drop policy if exists app_agent_sessions_select_if_visible on amux.app_agent_sessions;
create policy app_agent_sessions_select_if_visible on amux.app_agent_sessions
  for select to authenticated
  using (app_id in (select app_id from amux.caller_apps()));

-- ── 3. app_actions ──────────────────────────────────────────────────────────

create table if not exists amux.app_actions (
  id              uuid primary key default gen_random_uuid(),
  app_id          uuid not null references amux.apps(id) on delete cascade,
  session_id      uuid not null references amux.sessions(id) on delete cascade,
  message_id      uuid,
  -- auth.users.id as the gateway verified it from the app session cookie.
  user_id         uuid not null,
  user_email      text,
  name            text not null check (name ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  data            jsonb not null default '{}'::jsonb,
  client_id       text not null check (length(client_id) between 1 and 128),
  page            text,
  page_revision   text,
  deploy_revision text,
  gesture_age_ms  integer,
  status          text not null default 'queued'
                  check (status in ('queued', 'delivered', 'done', 'failed')),
  reply           text check (reply is null or length(reply) <= 4000),
  result          jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  finished_at     timestamptz,
  unique (app_id, user_id, client_id)
);
create index if not exists app_actions_app_created_idx
  on amux.app_actions (app_id, created_at desc);

comment on table amux.app_actions is
  'TeamClu: one visitor action on an app page and the agent''s answer. An action not finished within 24 hours reads as expired (amux.app_action_effective_status).';

alter table amux.app_actions enable row level security;
revoke all on amux.app_actions from anon, authenticated;
grant all on amux.app_actions to service_role;
grant select on amux.app_actions to authenticated;

-- Who works on the app reads its actions; a visitor reads their own.
drop policy if exists app_actions_select on amux.app_actions;
create policy app_actions_select on amux.app_actions
  for select to authenticated
  using (
    user_id = auth.uid()
    or app_id in (select app_id from amux.caller_apps() where level in ('write', 'admin'))
  );

-- ── 4. effective status ─────────────────────────────────────────────────────
--
-- No sweeper: an action left unfinished for a day is expired when read, and
-- can no longer be acknowledged.

create or replace function amux.app_action_effective_status(p_status text, p_created_at timestamptz)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when p_status in ('queued', 'delivered') and p_created_at < now() - interval '24 hours'
      then 'expired'
    else p_status
  end
$$;

-- ── 5. enable / disable ─────────────────────────────────────────────────────

create or replace function amux.app_agent_enable(
  p_app_id         uuid,
  p_session_id     uuid,
  p_agent_actor_id uuid,
  p_worktree_path  text default null
)
returns amux.app_agent_sessions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid      uuid := auth.uid();
  v_session  amux.sessions;
  v_agent    amux.actors;
  v_row      amux.app_agent_sessions;
begin
  if v_uid is null then
    raise exception 'not signed in' using errcode = '42501';
  end if;
  if (select level from amux.caller_app_access(p_app_id)) is distinct from 'admin' then
    raise exception 'enabling the main session needs admin on the app' using errcode = '42501';
  end if;

  select * into v_session from amux.sessions where id = p_session_id;
  if not found then
    raise exception 'session not found' using errcode = 'P0002';
  end if;
  if v_session.app_id is not null and v_session.app_id <> p_app_id then
    raise exception 'session belongs to another app' using errcode = '23505';
  end if;

  select * into v_agent from amux.actors where id = p_agent_actor_id;
  if not found or v_agent.actor_type <> 'agent' then
    raise exception 'agent actor not found' using errcode = 'P0002';
  end if;
  if v_agent.team_id <> v_session.team_id then
    raise exception 'agent and session are in different teams' using errcode = '22023';
  end if;
  if not exists (
    select 1 from amux.session_participants
     where session_id = p_session_id and actor_id = p_agent_actor_id
  ) then
    raise exception 'the agent is not a participant of the session' using errcode = '22023';
  end if;
  -- The caller must be in the session too: the main session shows every
  -- visitor's actions, so only people already in it may point an app at it.
  if not exists (
    select 1 from amux.session_participants sp
      join amux.actors a on a.id = sp.actor_id
     where sp.session_id = p_session_id and a.user_id = v_uid
  ) then
    raise exception 'you are not a participant of the session' using errcode = '42501';
  end if;

  update amux.sessions set app_id = p_app_id where id = p_session_id and app_id is null;

  insert into amux.app_agent_sessions as s
    (app_id, session_id, agent_actor_id, enabled, worktree_path, created_by_user_id)
  values
    (p_app_id, p_session_id, p_agent_actor_id, true, p_worktree_path, v_uid)
  on conflict (app_id) do update
     set session_id     = excluded.session_id,
         agent_actor_id = excluded.agent_actor_id,
         enabled        = true,
         worktree_path  = coalesce(excluded.worktree_path, s.worktree_path),
         updated_at     = now()
  returning * into v_row;
  return v_row;
end;
$$;

create or replace function amux.app_agent_disable(p_app_id uuid)
returns amux.app_agent_sessions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row amux.app_agent_sessions;
begin
  if (select level from amux.caller_app_access(p_app_id)) is distinct from 'admin' then
    raise exception 'disabling the main session needs admin on the app' using errcode = '42501';
  end if;
  update amux.app_agent_sessions
     set enabled = false, updated_at = now()
   where app_id = p_app_id
  returning * into v_row;
  if not found then
    raise exception 'the app has no main session' using errcode = 'P0002';
  end if;
  return v_row;
end;
$$;

-- ── 6. post an action (service role: the gateway) ──────────────────────────
--
-- Returns one row: the action and, when a message was written now, the
-- message row as json for the caller to fan out to the agent inbox. A repeat
-- of (app, user, client_id) returns the first action and no message.

create or replace function amux.post_app_action(
  p_app_id         uuid,
  p_user_id        uuid,
  p_user_email     text,
  p_name           text,
  p_data           jsonb,
  p_client_id      text,
  p_page           text default null,
  p_page_revision  text default null,
  p_gesture_age_ms integer default null
)
returns table (action jsonb, message jsonb, outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_main     amux.app_agent_sessions;
  v_app      amux.apps;
  v_team_id  uuid;
  v_existing amux.app_actions;
  v_action   amux.app_actions;
  v_msg      amux.messages;
  v_today    integer;
  v_meta     jsonb;
begin
  select * into v_existing from amux.app_actions
   where app_id = p_app_id and user_id = p_user_id and client_id = p_client_id;
  if found then
    return query select to_jsonb(v_existing), null::jsonb, 'duplicate'::text;
    return;
  end if;

  select * into v_main from amux.app_agent_sessions where app_id = p_app_id;
  if not found then
    return query select null::jsonb, null::jsonb, 'no_main_session'::text;
    return;
  end if;
  if not v_main.enabled then
    return query select null::jsonb, null::jsonb, 'agent_disabled'::text;
    return;
  end if;

  -- Serialise the cap check per app so concurrent posts cannot overshoot it.
  perform pg_advisory_xact_lock(hashtextextended('app_actions:' || p_app_id::text, 0));
  select count(*) into v_today from amux.app_actions
   where app_id = p_app_id and created_at >= date_trunc('day', now());
  if v_today >= v_main.daily_action_cap then
    return query select null::jsonb, null::jsonb, 'daily_cap'::text;
    return;
  end if;

  select * into v_app from amux.apps where id = p_app_id;
  select team_id into v_team_id from amux.sessions where id = v_main.session_id;

  insert into amux.app_actions
    (app_id, session_id, user_id, user_email, name, data, client_id,
     page, page_revision, deploy_revision, gesture_age_ms)
  values
    (p_app_id, v_main.session_id, p_user_id, p_user_email, p_name,
     coalesce(p_data, '{}'::jsonb), p_client_id, p_page, p_page_revision,
     v_app.deployed_revision, p_gesture_age_ms)
  returning * into v_action;

  v_meta := jsonb_build_object(
    'app_action', jsonb_build_object(
      'id', v_action.id,
      'appId', p_app_id,
      'appName', v_app.name,
      'name', p_name,
      'data', v_action.data,
      'userId', p_user_id,
      'userEmail', p_user_email,
      'page', p_page,
      'pageRevision', p_page_revision,
      'deployRevision', v_action.deploy_revision,
      'gestureAgeMs', p_gesture_age_ms
    ),
    'mention_actor_ids', jsonb_build_array(v_main.agent_actor_id)
  );

  insert into amux.messages (team_id, session_id, sender_actor_id, kind, content, metadata)
  values (
    v_team_id, v_main.session_id, null, 'app_action',
    format('[App 动作] %s · %s · 来自 %s', v_app.name, p_name, coalesce(p_user_email, p_user_id::text)),
    v_meta
  )
  returning * into v_msg;

  update amux.app_actions set message_id = v_msg.id where id = v_action.id
  returning * into v_action;

  return query select to_jsonb(v_action), to_jsonb(v_msg), 'created'::text;
end;
$$;

-- ── 7. read one action as its visitor (service role: the gateway) ──────────

create or replace function amux.get_app_action_for_visitor(
  p_app_id    uuid,
  p_action_id uuid,
  p_user_id   uuid
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
           'id', a.id,
           'name', a.name,
           'status', amux.app_action_effective_status(a.status, a.created_at),
           'reply', a.reply,
           'result', a.result,
           'createdAt', a.created_at,
           'finishedAt', a.finished_at
         )
    from amux.app_actions a
   where a.id = p_action_id and a.app_id = p_app_id and a.user_id = p_user_id
$$;

-- ── 8. acknowledge (the agent, through the Cloud API) ──────────────────────
--
-- 'delivered' with a reply is a progress line ("处理中…"); 'done' and
-- 'failed' finish the action. A finished or expired action cannot be
-- acknowledged again.

create or replace function amux.ack_app_action(
  p_app_id    uuid,
  p_action_id uuid,
  p_status    text,
  p_reply     text default null,
  p_result    jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row amux.app_actions;
begin
  if coalesce((select level from amux.caller_app_access(p_app_id)), '') not in ('write', 'admin') then
    raise exception 'acknowledging an action needs write on the app' using errcode = '42501';
  end if;
  if p_status not in ('delivered', 'done', 'failed') then
    raise exception 'status must be delivered, done or failed' using errcode = '22023';
  end if;

  select * into v_row from amux.app_actions
   where id = p_action_id and app_id = p_app_id
   for update;
  if not found then
    raise exception 'action not found' using errcode = 'P0002';
  end if;
  if amux.app_action_effective_status(v_row.status, v_row.created_at) in ('done', 'failed', 'expired') then
    raise exception 'action is already %', amux.app_action_effective_status(v_row.status, v_row.created_at)
      using errcode = '55000';
  end if;

  update amux.app_actions
     set status      = p_status,
         reply       = coalesce(p_reply, reply),
         result      = coalesce(p_result, result),
         updated_at  = now(),
         finished_at = case when p_status in ('done', 'failed') then now() else null end
   where id = p_action_id
  returning * into v_row;

  return to_jsonb(v_row)
         || jsonb_build_object('status', amux.app_action_effective_status(v_row.status, v_row.created_at));
end;
$$;

-- ── 9. grants ───────────────────────────────────────────────────────────────

revoke all on function amux.app_agent_enable(uuid, uuid, uuid, text) from public, anon;
grant execute on function amux.app_agent_enable(uuid, uuid, uuid, text) to authenticated, service_role;

revoke all on function amux.app_agent_disable(uuid) from public, anon;
grant execute on function amux.app_agent_disable(uuid) to authenticated, service_role;

revoke all on function amux.post_app_action(uuid, uuid, text, text, jsonb, text, text, text, integer) from public, anon, authenticated;
grant execute on function amux.post_app_action(uuid, uuid, text, text, jsonb, text, text, text, integer) to service_role;

revoke all on function amux.get_app_action_for_visitor(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function amux.get_app_action_for_visitor(uuid, uuid, uuid) to service_role;

revoke all on function amux.ack_app_action(uuid, uuid, text, text, jsonb) from public, anon;
grant execute on function amux.ack_app_action(uuid, uuid, text, text, jsonb) to authenticated, service_role;

grant execute on function amux.app_action_effective_status(text, timestamptz) to authenticated, service_role;
