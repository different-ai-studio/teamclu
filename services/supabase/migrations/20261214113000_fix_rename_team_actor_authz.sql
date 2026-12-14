-- amux.rename_team still joined amux.members.user_id. That column went away
-- when identity moved onto actors, so PATCH /v1/teams/:id failed with 42703
-- on every database that has the full migration history.
--
-- Authorize the same way as the other team-admin RPCs: the caller must have
-- an actor on this team, and current_team_role must be owner or admin.
-- A NULL role has to be an explicit denial. `IF NULL THEN` does not enter
-- the branch, which is how a missing role used to be treated as allowed.

create or replace function amux.rename_team(p_team_id uuid, p_name text)
returns table(team_id uuid, team_name text, team_slug text)
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth'
as $$
declare
  v_caller uuid;
  v_role text;
  v_new_name text;
begin
  if auth.uid() is null then
    raise exception 'rename_team requires an authenticated user'
      using errcode = '42501';
  end if;

  if p_team_id is null then
    raise exception 'team id is required'
      using errcode = '22023';
  end if;

  v_new_name := btrim(coalesce(p_name, ''));
  if v_new_name = '' then
    raise exception 'team name is required'
      using errcode = '22023';
  end if;

  if length(v_new_name) > 80 then
    raise exception 'team name too long (max 80 characters)'
      using errcode = '22001';
  end if;

  v_caller := amux.current_actor_id_for_team(p_team_id);
  v_role := amux.current_team_role(p_team_id);
  if v_caller is null or v_role is null or v_role not in ('owner', 'admin') then
    raise exception 'only team owners or admins can rename the team'
      using errcode = '42501';
  end if;

  update amux.teams
  set name = v_new_name
  where id = p_team_id;

  return query
  select
    t.id,
    t.name,
    t.slug
  from amux.teams t
  where t.id = p_team_id;
end;
$$;
