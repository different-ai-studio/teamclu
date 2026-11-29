-- App server actions — an app's own backend posts an action.
--
-- docs/specs/2026-11-29-app-agent-session-design.md §11 (P2).
--
-- P1 actions come from a page, from a visitor the gateway verified. A server
-- action comes from the app's deployment, authenticated by a per-deploy token
-- the Cloud API checks; there is no platform visitor behind it, only what the
-- app declares (subject_ref / subject_label), which nothing verifies.
--
--   amux.app_actions          origin ('page' | 'server'), user_id nullable for
--                             server actions, subject_ref / subject_label.
--   amux.app_agent_sessions   server_actions_enabled, off by default.
--   amux.post_app_server_action / get_app_server_action   service role only.
--   amux.app_agent_set_server_actions                     app admins.
--
-- Rollback: delete server-origin rows, drop the three functions, the index
-- and the columns, and set user_id not null again.

-- ── 1. app_actions ──────────────────────────────────────────────────────────

alter table amux.app_actions
  add column if not exists origin text not null default 'page',
  add column if not exists subject_ref text,
  add column if not exists subject_label text;

alter table amux.app_actions alter column user_id drop not null;

alter table amux.app_actions drop constraint if exists app_actions_origin_check;
alter table amux.app_actions add constraint app_actions_origin_check
  check (origin in ('page', 'server'));

alter table amux.app_actions drop constraint if exists app_actions_origin_identity;
alter table amux.app_actions add constraint app_actions_origin_identity check (
  (origin = 'page' and user_id is not null and subject_ref is null and subject_label is null)
  or (origin = 'server' and user_id is null)
);

alter table amux.app_actions drop constraint if exists app_actions_subject_length;
alter table amux.app_actions add constraint app_actions_subject_length check (
  (subject_ref is null or length(subject_ref) <= 200)
  and (subject_label is null or length(subject_label) <= 200)
);

-- unique (app_id, user_id, client_id) does not hold for a null user_id.
create unique index if not exists app_actions_server_client_idx
  on amux.app_actions (app_id, client_id) where origin = 'server';

-- ── 2. the switch ───────────────────────────────────────────────────────────

alter table amux.app_agent_sessions
  add column if not exists server_actions_enabled boolean not null default false;

create or replace function amux.app_agent_set_server_actions(p_app_id uuid, p_enabled boolean)
returns amux.app_agent_sessions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row amux.app_agent_sessions;
begin
  if (select level from amux.caller_app_access(p_app_id)) is distinct from 'admin' then
    raise exception 'changing server actions needs admin on the app' using errcode = '42501';
  end if;
  update amux.app_agent_sessions
     set server_actions_enabled = p_enabled, updated_at = now()
   where app_id = p_app_id
  returning * into v_row;
  if not found then
    raise exception 'the app has no main session' using errcode = 'P0002';
  end if;
  return v_row;
end;
$$;

-- ── 3. post a server action (service role: the Cloud API, after the token) ──
--
-- Same shape and order as post_app_action, plus the switch. A repeat of
-- (app, client_id) returns the first action and no message.

create or replace function amux.post_app_server_action(
  p_app_id        uuid,
  p_name          text,
  p_data          jsonb,
  p_client_id     text,
  p_subject_ref   text default null,
  p_subject_label text default null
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
  v_who      text;
begin
  select * into v_existing from amux.app_actions
   where app_id = p_app_id and origin = 'server' and client_id = p_client_id;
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
  if not v_main.server_actions_enabled then
    return query select null::jsonb, null::jsonb, 'server_actions_off'::text;
    return;
  end if;

  -- The daily cap counts both origins, under the same lock as page actions.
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
    (app_id, session_id, origin, user_id, subject_ref, subject_label,
     name, data, client_id, deploy_revision)
  values
    (p_app_id, v_main.session_id, 'server', null, p_subject_ref, p_subject_label,
     p_name, coalesce(p_data, '{}'::jsonb), p_client_id, v_app.deployed_revision)
  returning * into v_action;

  v_meta := jsonb_build_object(
    'app_action', jsonb_build_object(
      'id', v_action.id,
      'appId', p_app_id,
      'appName', v_app.name,
      'origin', 'server',
      'name', p_name,
      'data', v_action.data,
      'subject', jsonb_build_object('ref', p_subject_ref, 'label', p_subject_label),
      'deployRevision', v_action.deploy_revision
    ),
    'mention_actor_ids', jsonb_build_array(v_main.agent_actor_id)
  );

  v_who := coalesce(nullif(p_subject_label, ''), nullif(p_subject_ref, ''));
  insert into amux.messages (team_id, session_id, sender_actor_id, kind, content, metadata)
  values (
    v_team_id, v_main.session_id, null, 'app_action',
    case
      when v_who is null then format('[App 动作 · 后端] %s · %s', v_app.name, p_name)
      else format('[App 动作 · 后端] %s · %s · %s（App 声明）', v_app.name, p_name, v_who)
    end,
    v_meta
  )
  returning * into v_msg;

  update amux.app_actions set message_id = v_msg.id where id = v_action.id
  returning * into v_action;

  return query select to_jsonb(v_action), to_jsonb(v_msg), 'created'::text;
end;
$$;

-- ── 4. reads: each side sees only its own origin ───────────────────────────

create or replace function amux.get_app_server_action(p_app_id uuid, p_action_id uuid)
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
           'subjectRef', a.subject_ref,
           'createdAt', a.created_at,
           'finishedAt', a.finished_at
         )
    from amux.app_actions a
   where a.id = p_action_id and a.app_id = p_app_id and a.origin = 'server'
$$;

-- A visitor never reads a server action (user_id is null there anyway; the
-- origin check says so explicitly).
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
     and a.origin = 'page'
$$;

-- ── 5. grants ───────────────────────────────────────────────────────────────

revoke all on function amux.app_agent_set_server_actions(uuid, boolean) from public, anon;
grant execute on function amux.app_agent_set_server_actions(uuid, boolean) to authenticated, service_role;

revoke all on function amux.post_app_server_action(uuid, text, jsonb, text, text, text) from public, anon, authenticated;
grant execute on function amux.post_app_server_action(uuid, text, jsonb, text, text, text) to service_role;

revoke all on function amux.get_app_server_action(uuid, uuid) from public, anon, authenticated;
grant execute on function amux.get_app_server_action(uuid, uuid) to service_role;

revoke all on function amux.get_app_action_for_visitor(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function amux.get_app_action_for_visitor(uuid, uuid, uuid) to service_role;
