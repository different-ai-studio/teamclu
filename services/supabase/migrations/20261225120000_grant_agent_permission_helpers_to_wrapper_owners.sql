-- Let historical SECURITY DEFINER wrappers call the locked-down permission
-- helpers (docs/specs/2026-12-18-team-agent-access-by-member-and-role-design.md).
--
-- 20261220100000 replaced check_agent_permission and can_prompt_agent with
-- bodies that call may_read_agent_permission / effective_agent_permission, then
-- revoked those helpers from PUBLIC, anon and authenticated. CREATE OR REPLACE
-- keeps the wrapper's existing owner. On Hangzhou Dev the wrappers are still
-- owned by teamclu_dev_migration_owner, while the helpers were created by the
-- current runner and granted only to that owner and service_role. Nested calls
-- then fail with "permission denied for function may_read_agent_permission",
-- Cloud API returns 403, and daemons drop the turn.
--
-- Grant EXECUTE on the helpers to whoever currently owns the wrappers. An
-- environment whose owners already match is unchanged. authenticated still
-- cannot call the helpers directly.
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

do $$
declare
  wrapper_owner name;
begin
  for wrapper_owner in
    select distinct pg_get_userbyid(p.proowner)
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'amux'
       and (
         p.proname in ('check_agent_permission', 'can_prompt_agent')
         or p.prosrc like '%may_read_agent_permission%'
         or p.prosrc like '%effective_agent_permission%'
       )
  loop
    execute format(
      'grant execute on function amux.may_read_agent_permission(uuid, uuid) to %I',
      wrapper_owner
    );
    execute format(
      'grant execute on function amux.effective_agent_permission(uuid, uuid) to %I',
      wrapper_owner
    );
  end loop;
end $$;

do $$
declare
  wrapper record;
begin
  for wrapper in
    select p.proname, pg_get_userbyid(p.proowner) as owner
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'amux'
       and p.proname in ('check_agent_permission', 'can_prompt_agent')
  loop
    if not has_function_privilege(
         wrapper.owner,
         'amux.may_read_agent_permission(uuid, uuid)',
         'execute'
       )
       or not has_function_privilege(
         wrapper.owner,
         'amux.effective_agent_permission(uuid, uuid)',
         'execute'
       ) then
      raise exception
        'agent permission wrapper % owner % cannot execute permission helpers',
        wrapper.proname,
        wrapper.owner;
    end if;
  end loop;

  if has_function_privilege(
       'authenticated',
       'amux.may_read_agent_permission(uuid, uuid)',
       'execute'
     )
     or has_function_privilege(
       'authenticated',
       'amux.effective_agent_permission(uuid, uuid)',
       'execute'
     ) then
    raise exception 'authenticated must not execute agent permission helpers';
  end if;
end $$;
