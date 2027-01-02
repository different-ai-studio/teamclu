-- Approvals: tokens for token connections, and requests the agent's machine carries out.
--
-- A token connection keeps no credential. For each write request the cloud
-- signs a short-lived token that says who asked, and the agent's machine sends
-- the request with it. The business system decides from that person's
-- permissions: carry out, refuse, or hold for approval.
--
-- This file adds:
--
--   1. amux.approval_token_calls — one row per token signed. The request body
--      is not stored, only its SHA-256. A row past expires_at with no outcome
--      is a token that was signed and never reported back.
--   2. the request status `approved`: approved, waiting for the agent's
--      machine to send it. A request on a token connection goes
--        pending -> approved -> executing -> succeeded / failed / unknown
--      and a request on a forward connection keeps going straight from
--      pending to executing, as before.
--   3. amux.approval_take_for_agent — the agent that submitted an approved
--      request takes it once; that moves it to executing.
--
-- The email a token names is read by the Cloud API through the auth admin
-- API: the Hangzhou migration role has no privileges on auth.users.
--
-- The functions are new and SECURITY INVOKER; the older ones stay as they
-- are. On Hangzhou those may still belong to an earlier owner, which the
-- migration role cannot replace (deploy/db-migrate-psql/README.md).
-- service_role, the only caller, already holds every privilege used here.
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

-- ── 1. One row per token ─────────────────────────────────────────────────────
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

-- ── 2. The `approved` status ─────────────────────────────────────────────────
alter table amux.approval_requests drop constraint if exists approval_requests_status_check;
alter table amux.approval_requests add constraint approval_requests_status_check
  check (status in (
    'pending', 'approved', 'rejected', 'expired', 'stale',
    'executing', 'succeeded', 'failed', 'unknown'));

create index if not exists approval_requests_approved_idx
  on amux.approval_requests (expires_at) where status = 'approved';

-- Approving a request on a token connection does not start it: the cloud has
-- nothing to send it with. amux.approval_claim_execution still decides whether
-- this person may approve. When it claims a token request, the same
-- transaction turns that into `approved` and the answer is 'approved'.
-- Everything else answers as before.
create function amux.approval_claim_request(
  p_request_id uuid, p_user_id uuid, p_actor_id uuid, p_note text
) returns text
language plpgsql
set search_path to 'public', 'amux' as $$
declare
  v_outcome text;
begin
  v_outcome := amux.approval_claim_execution(p_request_id, p_user_id, p_actor_id, p_note);
  if v_outcome is distinct from 'claimed' then return v_outcome; end if;

  update amux.approval_requests r
     set status = 'approved', execution_started_at = null, updated_at = now()
    from amux.approval_actions a
    join amux.approval_connections c on c.id = a.connection_id
   where r.id = p_request_id and a.id = r.action_id and c.mode = 'token';
  if found then return 'approved'; end if;
  return v_outcome;
end;
$$;

-- ── 3. The agent takes an approved request, once ─────────────────────────────
-- Answers: taken, not_found (also when another agent asks), not_approved, expired.
create function amux.approval_take_for_agent(
  p_request_id uuid, p_agent_actor_id uuid
) returns text
language plpgsql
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

-- An approved request nobody took expires like a pending one. A null team
-- means every team.
create function amux.approval_expire_approved(p_team_id uuid) returns void
language sql
set search_path to 'public', 'amux' as $$
  update amux.approval_requests
     set status = 'expired', updated_at = now()
   where status = 'approved' and expires_at <= now()
     and (p_team_id is null or team_id = p_team_id);
$$;

-- What the Cloud API calls in place of amux.approval_settle and
-- amux.approval_take_due_notices: the same work, approved requests included.
create function amux.approval_settle_requests(p_team_id uuid) returns void
language plpgsql
set search_path to 'public', 'amux' as $$
begin
  perform amux.approval_settle(p_team_id);
  if p_team_id is not null then
    perform amux.approval_expire_approved(p_team_id);
  end if;
end;
$$;

create function amux.approval_take_due_request_notices(p_limit integer)
returns setof amux.approval_requests
language plpgsql
set search_path to 'public', 'amux' as $$
begin
  perform amux.approval_expire_approved(null);
  return query select * from amux.approval_take_due_notices(p_limit);
end;
$$;

-- The session is owed the news of an approval too: that message is what tells
-- the agent to send the request. Complements approval_requests_owe_notice.
create function amux.approval_requests_owe_approved_notice()
returns trigger language plpgsql
set search_path to 'public', 'amux' as $$
begin
  if new.session_id is null or new.status is not distinct from old.status then
    return new;
  end if;
  if old.status = 'approved' and new.status in ('expired', 'stale') then
    new.notify_due_at := now();
  elsif new.status = 'approved' then
    new.notify_due_at := now() + interval '2 minutes';
  end if;
  return new;
end;
$$;
drop trigger if exists approval_requests_owe_approved_notice on amux.approval_requests;
create trigger approval_requests_owe_approved_notice
  before update of status on amux.approval_requests
  for each row execute function amux.approval_requests_owe_approved_notice();

revoke all on function amux.approval_claim_request(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function amux.approval_claim_request(uuid, uuid, uuid, text) to service_role;
revoke all on function amux.approval_take_for_agent(uuid, uuid) from public, anon, authenticated;
grant execute on function amux.approval_take_for_agent(uuid, uuid) to service_role;
revoke all on function amux.approval_expire_approved(uuid) from public, anon, authenticated;
grant execute on function amux.approval_expire_approved(uuid) to service_role;
revoke all on function amux.approval_settle_requests(uuid) from public, anon, authenticated;
grant execute on function amux.approval_settle_requests(uuid) to service_role;
revoke all on function amux.approval_take_due_request_notices(integer) from public, anon, authenticated;
grant execute on function amux.approval_take_due_request_notices(integer) to service_role;
revoke all on function amux.approval_requests_owe_approved_notice() from public, anon, authenticated;
