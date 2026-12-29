-- Approval API rules: approve one write request, matched by method and path.
-- docs/specs/2026-12-26-approval-api-rules-design.md
--
-- A rule is an approval action of kind 'api': it reuses the action's roles,
-- version and requests. Its match lives in write_request ({method, path}).
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

-- Off by default: a call no rule matches is sent without approval, which must
-- not open up credentials stored before this existed.
alter table amux.approval_connections
  add column if not exists direct_calls boolean not null default false;
comment on column amux.approval_connections.direct_calls is
  'Agents may send write requests here; only those matching an api rule wait for approval.';

alter table amux.approval_actions
  add column if not exists kind text not null default 'change' check (kind in ('change', 'api'));
create index if not exists approval_actions_connection_idx on amux.approval_actions (connection_id);

alter table amux.approval_requests add column if not exists api_request jsonb
  check (api_request is null or jsonb_typeof(api_request) = 'object');
comment on column amux.approval_requests.api_request is
  'The exact request to send once approved ({method, path, body}). Null for field-level actions.';

-- Anyone active in the team may submit a call an api rule catches: without the
-- rule the same call would have gone straight through.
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
    when p_ability = 'submit' and exists (
      select 1 from amux.approval_actions x where x.id = p_action_id and x.kind = 'api'
    ) then null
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

revoke all on function amux.approval_member_reason(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function amux.approval_member_reason(uuid, uuid, uuid, text) to service_role;
