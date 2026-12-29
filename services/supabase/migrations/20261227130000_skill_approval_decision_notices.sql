-- Skill approvals: retry the announcement of an approval or a rejection.
-- docs/specs/2026-12-24-skill-approval-phase1-design.md §4
--
-- 20261226100000 left these to the call that made the decision; if that call
-- could not post, or the process died, the session never heard the result. Now
-- every outcome is owed from the moment it is stored. A decision gets two
-- minutes for its own call to announce and acknowledge it; what ended on its
-- own is due at once, as before.
--
-- Release the Cloud API right after this: the previous version announces a
-- decision without acknowledging it, so the session would be told twice.
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

create or replace function amux.approval_requests_owe_notice()
returns trigger language plpgsql
set search_path to 'public', 'amux' as $$
begin
  if new.session_id is null or new.status is not distinct from old.status then
    return new;
  end if;
  if (old.status = 'pending' and new.status in ('expired', 'stale'))
    or (new.status = 'unknown' and new.result_summary ->> 'reason' = 'execution_timed_out')
  then
    new.notify_due_at := now();
  elsif new.status in ('rejected', 'succeeded', 'failed', 'unknown', 'stale') then
    new.notify_due_at := now() + interval '2 minutes';
  end if;
  return new;
end;
$$;
