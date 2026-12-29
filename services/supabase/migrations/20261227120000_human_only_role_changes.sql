-- Only a person may change roles.
--
-- An agent account copies its inviter's org roles, so amux.is_org_role_manager
-- answers true for the agent of an owner or admin. With its own token such an
-- agent could hand out roles, including the ones that approve its requests.
--
-- RESTRICTIVE policies narrow the existing write policies without replacing
-- them. Reads, service_role and SECURITY DEFINER paths (joining a team,
-- claiming an invite, support accounts) are unchanged.
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

create or replace function amux.caller_is_agent()
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from amux.actors a
     where a.user_id = auth.uid() and a.actor_type = 'agent'
  );
$$;
comment on function amux.caller_is_agent() is
  'Whether the signed-in account is an agent in any team.';
revoke all on function amux.caller_is_agent() from public, anon;
grant execute on function amux.caller_is_agent() to authenticated, service_role;

-- Asks for a member seat rather than only "not an agent": an agent removed from
-- its team has no actor left, but its account keeps the roles it copied.
create or replace function amux.caller_is_human_org_member(p_org_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select not amux.caller_is_agent()
     and exists (
       select 1
         from amux.actors a
         join amux.teams t on t.id = a.team_id
        where t.oid = p_org_id
          and a.user_id = auth.uid()
          and a.actor_type = 'member'
     );
$$;
comment on function amux.caller_is_human_org_member(uuid) is
  'Whether the signed-in account is a person with a seat in a team of this org.';
revoke all on function amux.caller_is_human_org_member(uuid) from public, anon;
grant execute on function amux.caller_is_human_org_member(uuid) to authenticated, service_role;

-- ── Who holds which collaboration role ──────────────────────────────────────

drop policy if exists org_roles_users_human_insert on amux.org_roles_users;
create policy org_roles_users_human_insert on amux.org_roles_users
  as restrictive for insert to authenticated
  with check (amux.caller_is_human_org_member(org_id));

drop policy if exists org_roles_users_human_update on amux.org_roles_users;
create policy org_roles_users_human_update on amux.org_roles_users
  as restrictive for update to authenticated
  using (amux.caller_is_human_org_member(org_id))
  with check (amux.caller_is_human_org_member(org_id));

drop policy if exists org_roles_users_human_delete on amux.org_roles_users;
create policy org_roles_users_human_delete on amux.org_roles_users
  as restrictive for delete to authenticated
  using (amux.caller_is_human_org_member(org_id));

-- ── Role catalog and staff grants ───────────────────────────────────────────
-- Partner deployments share these two tables with their own staff system, whose
-- users need not have a TeamClu seat. Only agents are refused here.

drop policy if exists roles_no_agent_insert on public.roles;
create policy roles_no_agent_insert on public.roles
  as restrictive for insert to authenticated
  with check (not amux.caller_is_agent());

drop policy if exists roles_no_agent_update on public.roles;
create policy roles_no_agent_update on public.roles
  as restrictive for update to authenticated
  using (not amux.caller_is_agent())
  with check (not amux.caller_is_agent());

drop policy if exists roles_no_agent_delete on public.roles;
create policy roles_no_agent_delete on public.roles
  as restrictive for delete to authenticated
  using (not amux.caller_is_agent());

drop policy if exists roles_users_no_agent_insert on public.roles_users;
create policy roles_users_no_agent_insert on public.roles_users
  as restrictive for insert to authenticated
  with check (not amux.caller_is_agent());

drop policy if exists roles_users_no_agent_update on public.roles_users;
create policy roles_users_no_agent_update on public.roles_users
  as restrictive for update to authenticated
  using (not amux.caller_is_agent())
  with check (not amux.caller_is_agent());

drop policy if exists roles_users_no_agent_delete on public.roles_users;
create policy roles_users_no_agent_delete on public.roles_users
  as restrictive for delete to authenticated
  using (not amux.caller_is_agent());
