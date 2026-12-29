-- Skill approvals, phase 1: eligibility and transitions.
-- docs/specs/2026-12-24-skill-approval-phase1-design.md §3
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

-- A person qualifies only as an active human member of the team. Agent
-- accounts copy their inviter's org roles, so the role check alone would let
-- an agent submit or approve.
create or replace function amux.approval_member_reason(
  p_team_id uuid, p_user_id uuid, p_action_id uuid, p_ability text
) returns text
language sql stable security definer
set search_path to 'public', 'amux' as $$
  select case
    when p_ability not in ('submit', 'approve') then 'invalid_ability'
    when p_user_id is null or not exists (
      select 1
        from amux.actors a
        join amux.members m on m.id = a.id
       where a.team_id = p_team_id
         and a.user_id = p_user_id
         and a.actor_type = 'member'
         and m.status = 'active'
    ) then 'not_team_member'
    when not exists (
      select 1 from amux.approval_actions x
       where x.id = p_action_id and x.team_id = p_team_id and x.status = 'active'
    ) then 'action_unavailable'
    when not exists (
      select 1
        from amux.approval_action_roles ar
        join public.roles r on r.id = ar.role_id and r.status = 'active'
        join amux.teams t on t.id = p_team_id
        join amux.org_roles_users ru
          on ru.role_id = ar.role_id
         and ru.user_id = p_user_id
         and ru.org_id = t.oid
         and ru.status = 'active'
         and ru.store_id is null
         and ru.deleted_at is null
         and (ru.expires_at is null or ru.expires_at > now())
       where ar.action_id = p_action_id
         and ar.ability = p_ability
    ) then 'role_missing'
    else null
  end;
$$;

create or replace function amux.approval_has_other_approver(
  p_team_id uuid, p_action_id uuid, p_exclude_user_id uuid
) returns boolean
language sql stable security definer
set search_path to 'public', 'amux' as $$
  select exists (
    select 1
      from amux.actors a
     where a.team_id = p_team_id
       and a.actor_type = 'member'
       and a.user_id is not null
       and a.user_id is distinct from p_exclude_user_id
       and amux.approval_member_reason(p_team_id, a.user_id, p_action_id, 'approve') is null
  );
$$;

-- Who asked the agent: the sender of a recent human message in a session the
-- agent sits in. The caller names the message; the database decides whose it is.
create or replace function amux.approval_resolve_trigger(
  p_team_id uuid, p_agent_actor_id uuid, p_session_id uuid, p_message_id uuid
) returns table (user_id uuid, actor_id uuid, reason text)
language plpgsql stable security definer
set search_path to 'public', 'amux' as $$
declare
  v_msg record;
begin
  if not exists (
    select 1
      from amux.sessions s
      join amux.session_participants sp on sp.session_id = s.id
      join amux.actors a on a.id = sp.actor_id
     where s.id = p_session_id and s.team_id = p_team_id
       and a.id = p_agent_actor_id and a.actor_type = 'agent'
  ) then
    return query select null::uuid, null::uuid, 'agent_not_in_session'::text;
    return;
  end if;

  select m.created_at, a.id as sender_id, a.user_id as sender_user, a.actor_type
    into v_msg
    from amux.messages m
    join amux.actors a on a.id = m.sender_actor_id
   where m.id = p_message_id and m.session_id = p_session_id and m.team_id = p_team_id
     and m.kind = 'text';
  if not found then
    return query select null::uuid, null::uuid, 'message_not_found'::text;
    return;
  end if;
  if v_msg.created_at < now() - interval '2 hours' then
    return query select null::uuid, null::uuid, 'message_too_old'::text;
    return;
  end if;
  if v_msg.actor_type <> 'member' or v_msg.sender_user is null then
    return query select null::uuid, null::uuid, 'sender_not_member'::text;
    return;
  end if;
  return query select v_msg.sender_user, v_msg.sender_id, null::text;
end;
$$;

create or replace function amux.approval_claim_execution(
  p_request_id uuid, p_user_id uuid, p_actor_id uuid, p_note text
) returns text
language plpgsql security definer
set search_path to 'public', 'amux' as $$
declare
  r amux.approval_requests%rowtype;
  v_reason text;
begin
  select * into r from amux.approval_requests where id = p_request_id for update;
  if not found then return 'not_found'; end if;
  if r.status <> 'pending' then return 'not_pending'; end if;
  if r.expires_at <= now() then
    update amux.approval_requests set status = 'expired', updated_at = now() where id = r.id;
    return 'expired';
  end if;
  if p_user_id = r.requester_user_id then return 'self_approval'; end if;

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

create or replace function amux.approval_reject(
  p_request_id uuid, p_user_id uuid, p_actor_id uuid, p_note text
) returns text
language plpgsql security definer
set search_path to 'public', 'amux' as $$
declare
  r amux.approval_requests%rowtype;
  v_reason text;
begin
  select * into r from amux.approval_requests where id = p_request_id for update;
  if not found then return 'not_found'; end if;
  if r.status <> 'pending' then return 'not_pending'; end if;
  if r.expires_at <= now() then
    update amux.approval_requests set status = 'expired', updated_at = now() where id = r.id;
    return 'expired';
  end if;
  if p_user_id = r.requester_user_id then return 'self_approval'; end if;
  v_reason := amux.approval_member_reason(r.team_id, p_user_id, r.action_id, 'approve');
  if v_reason is not null then return 'approver_' || v_reason; end if;

  update amux.approval_requests
     set status = 'rejected',
         decided_by_user_id = p_user_id,
         decided_by_actor_id = p_actor_id,
         decided_at = now(),
         decision_note = p_note,
         updated_at = now()
   where id = r.id;
  return 'rejected';
end;
$$;

create or replace function amux.approval_finish(
  p_request_id uuid, p_status text, p_result jsonb
) returns boolean
language plpgsql security definer
set search_path to 'public', 'amux' as $$
begin
  if p_status not in ('succeeded', 'failed', 'unknown', 'stale') then
    raise exception 'invalid final status %', p_status using errcode = '22023';
  end if;
  update amux.approval_requests
     set status = p_status,
         executed_at = case when p_status = 'stale' then null else now() end,
         result_summary = p_result,
         updated_at = now()
   where id = p_request_id and status = 'executing';
  return found;
end;
$$;

-- Lazy housekeeping on every read; safety never depends on it running.
create or replace function amux.approval_settle(p_team_id uuid) returns void
language sql security definer
set search_path to 'public', 'amux' as $$
  update amux.approval_requests
     set status = 'expired', updated_at = now()
   where team_id = p_team_id and status = 'pending' and expires_at <= now();
  update amux.approval_requests
     set status = 'unknown',
         result_summary = coalesce(result_summary, '{}'::jsonb)
                          || '{"reason":"execution_timed_out"}'::jsonb,
         updated_at = now()
   where team_id = p_team_id and status = 'executing'
     and execution_started_at < now() - interval '5 minutes';
$$;

do $grants$
declare
  fn text;
begin
  foreach fn in array array[
    'amux.approval_member_reason(uuid, uuid, uuid, text)',
    'amux.approval_has_other_approver(uuid, uuid, uuid)',
    'amux.approval_resolve_trigger(uuid, uuid, uuid, uuid)',
    'amux.approval_claim_execution(uuid, uuid, uuid, text)',
    'amux.approval_reject(uuid, uuid, uuid, text)',
    'amux.approval_finish(uuid, text, jsonb)',
    'amux.approval_settle(uuid)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end
$grants$;
