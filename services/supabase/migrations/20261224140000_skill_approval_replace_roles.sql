-- Skill approvals: replace an action's role grants in one transaction.
-- docs/specs/2026-12-24-skill-approval-phase1-design.md §5
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

create or replace function amux.approval_replace_action_roles(
  p_action_id uuid,
  p_submit uuid[],
  p_approve uuid[],
  p_granted_by uuid
) returns void
language plpgsql security definer
set search_path to 'public', 'amux' as $$
declare
  v_org uuid;
  v_role uuid;
begin
  select t.oid into v_org
    from amux.approval_actions a
    join amux.teams t on t.id = a.team_id
   where a.id = p_action_id;
  if v_org is null then
    raise exception 'approval action % was not found', p_action_id
      using errcode = '23514';
  end if;

  foreach v_role in array coalesce(p_submit, '{}'::uuid[]) || coalesce(p_approve, '{}'::uuid[])
  loop
    if v_role is null or not exists (
      select 1 from public.roles r where r.id = v_role and r.org_id = v_org
    ) then
      raise exception 'role % is not in this team''s org', v_role
        using errcode = '23514';
    end if;
  end loop;

  delete from amux.approval_action_roles where action_id = p_action_id;

  insert into amux.approval_action_roles (action_id, role_id, ability, granted_by)
  select p_action_id, role_id, 'submit', p_granted_by
    from (select distinct unnest(coalesce(p_submit, '{}'::uuid[])) as role_id) s;

  insert into amux.approval_action_roles (action_id, role_id, ability, granted_by)
  select p_action_id, role_id, 'approve', p_granted_by
    from (select distinct unnest(coalesce(p_approve, '{}'::uuid[])) as role_id) s;
end;
$$;

revoke all on function amux.approval_replace_action_roles(uuid, uuid[], uuid[], uuid)
  from public, anon, authenticated;
grant execute on function amux.approval_replace_action_roles(uuid, uuid[], uuid[], uuid)
  to service_role;
