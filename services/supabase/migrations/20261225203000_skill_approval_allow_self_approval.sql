-- Allow a requester who also has the approve role to decide their own request.
-- docs/specs/2026-12-24-skill-approval-phase1-design.md §3.2
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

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
       and amux.approval_member_reason(p_team_id, a.user_id, p_action_id, 'approve') is null
  );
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

do $grants$
declare
  fn text;
begin
  foreach fn in array array[
    'amux.approval_has_other_approver(uuid, uuid, uuid)',
    'amux.approval_claim_execution(uuid, uuid, uuid, text)',
    'amux.approval_reject(uuid, uuid, uuid, text)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end
$grants$;
