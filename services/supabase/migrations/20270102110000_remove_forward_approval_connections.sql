-- Approvals: remove what is left of `forward` connections.
-- docs/specs/2026-12-31-approval-token-connections.md
--
-- The Cloud API no longer holds a business system's credential or sends
-- requests for it. Every connection now signs who asked (`mode = 'token'`).
-- This deletes the connections of the removed kind with their stored
-- credentials, actions, rules, role grants and requests. Left in place they
-- would keep their names taken and their roles undeletable.
--
-- The schema stays: token connections use the same tables and functions, and
-- the older functions may belong to an earlier owner on Hangzhou.
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

-- These tables force row level security, and the owner policy names the role
-- that created them. Let the role applying this file see the rows meanwhile.
drop policy if exists approval_connections_cleanup on amux.approval_connections;
create policy approval_connections_cleanup on amux.approval_connections
  for all to current_user using (true) with check (true);
drop policy if exists approval_actions_cleanup on amux.approval_actions;
create policy approval_actions_cleanup on amux.approval_actions
  for all to current_user using (true) with check (true);
drop policy if exists approval_requests_cleanup on amux.approval_requests;
create policy approval_requests_cleanup on amux.approval_requests
  for all to current_user using (true) with check (true);

delete from amux.approval_requests r
 using amux.approval_actions a, amux.approval_connections c
 where a.id = r.action_id and c.id = a.connection_id and c.mode = 'forward';

-- approval_action_roles goes with its action.
delete from amux.approval_actions a
 using amux.approval_connections c
 where c.id = a.connection_id and c.mode = 'forward';

delete from amux.approval_connections where mode = 'forward';

drop policy if exists approval_requests_cleanup on amux.approval_requests;
drop policy if exists approval_actions_cleanup on amux.approval_actions;
drop policy if exists approval_connections_cleanup on amux.approval_connections;
