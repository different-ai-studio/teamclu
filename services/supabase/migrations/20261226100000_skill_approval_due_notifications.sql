-- Skill approvals: tell the original session when a request ends on its own.
-- docs/specs/2026-12-24-skill-approval-phase1-design.md §4
--
-- An approval or a rejection is announced by the call that made it. A request
-- that expires, times out while executing, or is voided because the requester
-- lost the role has no such call, so the row remembers that it is owed an
-- announcement and the Cloud API delivers it.
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

alter table amux.approval_requests add column if not exists notify_due_at timestamptz;
comment on column amux.approval_requests.notify_due_at is
  'When to (re)try announcing this outcome in the original session. Null: nothing owed.';

create index if not exists approval_requests_notify_due_idx
  on amux.approval_requests (notify_due_at) where notify_due_at is not null;
create index if not exists approval_requests_open_idx
  on amux.approval_requests (status, expires_at) where status in ('pending', 'executing');

create or replace function amux.approval_requests_owe_notice()
returns trigger language plpgsql
set search_path to 'public', 'amux' as $$
begin
  if new.session_id is not null and new.status is distinct from old.status and (
    (old.status = 'pending' and new.status in ('expired', 'stale'))
    or (new.status = 'unknown' and new.result_summary ->> 'reason' = 'execution_timed_out')
  ) then
    new.notify_due_at := now();
  end if;
  return new;
end;
$$;
drop trigger if exists approval_requests_owe_notice on amux.approval_requests;
create trigger approval_requests_owe_notice
  before update of status on amux.approval_requests
  for each row execute function amux.approval_requests_owe_notice();

-- Settle every team, then lease the outcomes still owed. The lease is short and
-- only an acknowledgement ends it, so a crash between the two retries. After a
-- day the notice is no longer worth sending.
create or replace function amux.approval_take_due_notices(p_limit integer)
returns setof amux.approval_requests
language plpgsql security definer
set search_path to 'public', 'amux' as $$
declare
  v_team uuid;
begin
  for v_team in
    select distinct r.team_id from amux.approval_requests r
     where (r.status = 'pending' and r.expires_at <= now())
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

create or replace function amux.approval_ack_notice(p_request_id uuid) returns void
language sql security definer
set search_path to 'public', 'amux' as $$
  update amux.approval_requests set notify_due_at = null where id = p_request_id;
$$;

do $grants$
declare
  fn text;
begin
  foreach fn in array array[
    'amux.approval_take_due_notices(integer)',
    'amux.approval_ack_notice(uuid)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end
$grants$;
