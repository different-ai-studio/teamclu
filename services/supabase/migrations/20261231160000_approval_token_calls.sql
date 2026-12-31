-- Approvals: tokens for token connections, and requests the agent's machine carries out.
--
-- A token connection keeps no credential. For each write request the cloud
-- signs a short-lived token that says who asked, and the agent's machine sends
-- the request with it. The business system decides from that person's
-- permissions: carry out, refuse, or hold for approval.
--
-- This file adds:
--
--   1. amux.approval_requester_email — the verified email of a person. A token
--      names people by email, so nothing is signed for someone without one.
--   2. amux.approval_token_calls — one row per token signed. The request body
--      is not stored, only its SHA-256. A row past expires_at with no outcome
--      is a token that was signed and never reported back.
--   3. the request status `approved`: approved, waiting for the agent's
--      machine to send it. A request on a token connection goes
--        pending -> approved -> executing -> succeeded / failed / unknown
--      and a request on a forward connection keeps going straight from
--      pending to executing, as before.
--   4. amux.approval_take_for_agent — the agent that submitted an approved
--      request takes it once; that moves it to executing.
--
-- Release the Cloud API together with this file: an older Cloud API does not
-- know the `approved` answer of amux.approval_claim_execution. Only requests
-- on a token connection get that answer, and only this version creates them.
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

-- ── 1. Verified email ────────────────────────────────────────────────────────
-- A real email is a confirmed one on a login account that is not deleted, not
-- an SSO account, and not on one of the domains the platform makes up for
-- accounts without an email. One person can have more than one login account
-- (a scan-to-login account and an email account linked to it), so when the
-- given account has none the person's other accounts are searched. Exactly one
-- distinct email there is used; none or several is no answer.
create or replace function amux.approval_requester_email(p_user_id uuid)
returns text
language sql stable security definer
set search_path = ''
as $$
  with real as (
    select u.id, lower(btrim(u.email::text)) as email
      from auth.users u
     where u.id in (select p.id from amux.person_identities(p_user_id) as p(id))
       and u.email_confirmed_at is not null
       and u.deleted_at is null
       and not u.is_sso_user
       and coalesce(btrim(u.email::text), '') <> ''
       and split_part(lower(btrim(u.email::text)), '@', 2) not in (
         'teamclu.wecom', 'teamclu.dingtalk', 'teamclu.feishu',
         'teamclu.email', 'teamclu.mobile', 'teamclu.support'
       )
  )
  select coalesce(
    (select r.email from real r where r.id = p_user_id),
    (select min(r.email) from real r having count(distinct r.email) = 1)
  );
$$;

comment on function amux.approval_requester_email(uuid) is
  'The verified email of the person behind a login account, or null. Used as the identity in approval tokens.';

-- ── 2. One row per token ─────────────────────────────────────────────────────
create table if not exists amux.approval_token_calls (
  id                 uuid primary key default gen_random_uuid(),
  team_id            uuid not null references amux.teams(id) on delete cascade,
  connection_id      uuid not null references amux.approval_connections(id) on delete cascade,
  request_id         uuid references amux.approval_requests(id) on delete set null,
  requester_user_id  uuid not null,
  requester_actor_id uuid references amux.actors(id) on delete set null,
  approver_user_id   uuid,
  agent_actor_id     uuid references amux.actors(id) on delete set null,
  session_id         uuid references amux.sessions(id) on delete set null,
  trigger_message_id uuid references amux.messages(id) on delete set null,
  method             text not null check (method in ('POST', 'PUT', 'PATCH', 'DELETE')),
  path               text not null check (char_length(path) between 1 and 2000),
  body_sha256        text not null check (body_sha256 ~ '^[0-9a-f]{64}$'),
  reason             text not null default '' check (char_length(reason) <= 500),
  issued_at          timestamptz not null default now(),
  expires_at         timestamptz not null,
  outcome            text check (outcome in ('succeeded', 'failed', 'unknown', 'approval_required')),
  http_status        integer,
  reported_at        timestamptz,
  check ((outcome is null) = (reported_at is null))
);

comment on table amux.approval_token_calls is
  'One row per approval token signed. id is the token''s jti. The request body is never stored, only its SHA-256.';
comment on column amux.approval_token_calls.request_id is
  'Set when the token was signed for an approved request; null for a first attempt.';
comment on column amux.approval_token_calls.outcome is
  'What the agent''s machine reported. Null past expires_at: signed, and nobody said whether it was sent.';

create index if not exists approval_token_calls_team_idx
  on amux.approval_token_calls (team_id, issued_at desc);
create index if not exists approval_token_calls_unreported_idx
  on amux.approval_token_calls (expires_at) where outcome is null;
create index if not exists approval_token_calls_request_idx
  on amux.approval_token_calls (request_id) where request_id is not null;

alter table amux.approval_token_calls enable row level security;
alter table amux.approval_token_calls force row level security;
drop policy if exists approval_token_calls_definer_owner on amux.approval_token_calls;
create policy approval_token_calls_definer_owner on amux.approval_token_calls
  for all to current_user using (true) with check (true);
revoke all on amux.approval_token_calls from anon, authenticated;
grant all on amux.approval_token_calls to service_role;

-- ── 3. The `approved` status ─────────────────────────────────────────────────
alter table amux.approval_requests drop constraint if exists approval_requests_status_check;
alter table amux.approval_requests add constraint approval_requests_status_check
  check (status in (
    'pending', 'approved', 'rejected', 'expired', 'stale',
    'executing', 'succeeded', 'failed', 'unknown'));

drop index if exists amux.approval_requests_open_idx;
create index approval_requests_open_idx
  on amux.approval_requests (status, expires_at) where status in ('pending', 'approved', 'executing');

-- Approving a request on a token connection does not start it: the cloud has
-- nothing to send it with. It becomes `approved` and the answer is 'approved';
-- everything else is unchanged and still answers 'claimed'.
create or replace function amux.approval_claim_execution(
  p_request_id uuid, p_user_id uuid, p_actor_id uuid, p_note text
) returns text
language plpgsql security definer
set search_path to 'public', 'amux' as $$
declare
  r amux.approval_requests%rowtype;
  v_reason text;
  v_token boolean;
begin
  select * into r from amux.approval_requests where id = p_request_id for update;
  if not found then return 'not_found'; end if;
  if r.status <> 'pending' then return 'not_pending'; end if;
  if r.expires_at <= now() then
    update amux.approval_requests set status = 'expired', updated_at = now() where id = r.id;
    return 'expired';
  end if;

  v_reason := amux.approval_member_reason(r.team_id, p_user_id, r.action_id, 'approve');
  if v_reason is not null then return 'approver_' || v_reason; end if;

  v_reason := amux.approval_member_reason(r.team_id, r.requester_user_id, r.action_id, 'submit');
  if v_reason is not null then
    update amux.approval_requests
       set status = 'stale',
           result_summary = jsonb_build_object('reason', 'requester_' || v_reason),
           updated_at = now()
     where id = r.id;
    return 'requester_' || v_reason;
  end if;

  select c.mode = 'token' into v_token
    from amux.approval_actions a
    join amux.approval_connections c on c.id = a.connection_id
   where a.id = r.action_id;

  if coalesce(v_token, false) then
    update amux.approval_requests
       set status = 'approved',
           decided_by_user_id = p_user_id,
           decided_by_actor_id = p_actor_id,
           decided_at = now(),
           decision_note = p_note,
           updated_at = now()
     where id = r.id;
    return 'approved';
  end if;

  update amux.approval_requests
     set status = 'executing',
         decided_by_user_id = p_user_id,
         decided_by_actor_id = p_actor_id,
         decided_at = now(),
         decision_note = p_note,
         execution_started_at = now(),
         updated_at = now()
   where id = r.id;
  return 'claimed';
end;
$$;

-- ── 4. The agent takes an approved request, once ─────────────────────────────
-- Answers: taken, not_found (also when another agent asks), not_approved, expired.
create or replace function amux.approval_take_for_agent(
  p_request_id uuid, p_agent_actor_id uuid
) returns text
language plpgsql security definer
set search_path to 'public', 'amux' as $$
declare
  r amux.approval_requests%rowtype;
begin
  select * into r from amux.approval_requests where id = p_request_id for update;
  if not found or r.agent_actor_id is null or r.agent_actor_id is distinct from p_agent_actor_id then
    return 'not_found';
  end if;
  if r.status <> 'approved' then return 'not_approved'; end if;
  if r.expires_at <= now() then
    update amux.approval_requests set status = 'expired', updated_at = now() where id = r.id;
    return 'expired';
  end if;
  update amux.approval_requests
     set status = 'executing', execution_started_at = now(), updated_at = now()
   where id = r.id;
  return 'taken';
end;
$$;

-- An approved request nobody took expires like a pending one.
create or replace function amux.approval_settle(p_team_id uuid) returns void
language sql security definer
set search_path to 'public', 'amux' as $$
  update amux.approval_requests
     set status = 'expired', updated_at = now()
   where team_id = p_team_id and status in ('pending', 'approved') and expires_at <= now();
  update amux.approval_requests
     set status = 'unknown',
         result_summary = coalesce(result_summary, '{}'::jsonb)
                          || '{"reason":"execution_timed_out"}'::jsonb,
         updated_at = now()
   where team_id = p_team_id and status = 'executing'
     and execution_started_at < now() - interval '5 minutes';
$$;

-- The session is owed the news of an approval too: that message is what tells
-- the agent to send the request.
create or replace function amux.approval_requests_owe_notice()
returns trigger language plpgsql
set search_path to 'public', 'amux' as $$
begin
  if new.session_id is null or new.status is not distinct from old.status then
    return new;
  end if;
  if (old.status in ('pending', 'approved') and new.status in ('expired', 'stale'))
    or (new.status = 'unknown' and new.result_summary ->> 'reason' = 'execution_timed_out')
  then
    new.notify_due_at := now();
  elsif new.status in ('approved', 'rejected', 'succeeded', 'failed', 'unknown', 'stale') then
    new.notify_due_at := now() + interval '2 minutes';
  end if;
  return new;
end;
$$;

create or replace function amux.approval_take_due_notices(p_limit integer)
returns setof amux.approval_requests
language plpgsql security definer
set search_path to 'public', 'amux' as $$
declare
  v_team uuid;
begin
  for v_team in
    select distinct r.team_id from amux.approval_requests r
     where (r.status in ('pending', 'approved') and r.expires_at <= now())
        or (r.status = 'executing' and r.execution_started_at < now() - interval '5 minutes')
  loop
    perform amux.approval_settle(v_team);
  end loop;

  return query
    update amux.approval_requests r
       set notify_due_at = now() + interval '2 minutes'
     where r.id in (
       select q.id from amux.approval_requests q
        where q.notify_due_at <= now()
          and q.updated_at > now() - interval '1 day'
        order by q.notify_due_at
        limit greatest(1, least(p_limit, 200))
        for update skip locked
     )
    returning r.*;
end;
$$;

do $grants$
declare
  fn text;
begin
  foreach fn in array array[
    'amux.approval_requester_email(uuid)',
    'amux.approval_claim_execution(uuid, uuid, uuid, text)',
    'amux.approval_take_for_agent(uuid, uuid)',
    'amux.approval_settle(uuid)',
    'amux.approval_take_due_notices(integer)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end
$grants$;
revoke all on function amux.approval_requests_owe_notice() from public, anon, authenticated;
