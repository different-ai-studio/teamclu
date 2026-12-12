-- The profile response does not contain contacts. Build it from the updated
-- member row and its metadata so the RPC owner needs no contact-helper access.
create or replace function amux.update_current_actor_profile(
  p_actor_id uuid,
  p_display_name text,
  p_avatar_url text default null
)
returns table (
  id uuid,
  team_id uuid,
  actor_type text,
  user_id uuid,
  invited_by_actor_id uuid,
  display_name text,
  avatar_url text,
  last_active_at timestamptz,
  created_at timestamptz,
  updated_at timestamptz,
  member_status text,
  team_role text,
  agent_types jsonb,
  default_agent_type text,
  agent_status text,
  default_workspace_id uuid
)
language plpgsql
security definer
set search_path = amux, public, auth
as $$
declare
  v_display_name text := nullif(btrim(p_display_name), '');
  v_avatar_url text := nullif(btrim(coalesce(p_avatar_url, '')), '');
begin
  if v_display_name is null then
    raise exception 'display name is required'
      using errcode = '23514';
  end if;

  return query
  with updated_actor as (
    update amux.actors a
       set display_name = v_display_name,
           avatar_url = v_avatar_url,
           updated_at = now()
     where a.id = p_actor_id
       and a.actor_type = 'member'
       and a.user_id = auth.uid()
    returning a.id, a.team_id, a.actor_type, a.user_id, a.invited_by_actor_id,
              a.display_name, a.avatar_url, a.last_active_at, a.created_at, a.updated_at
  )
  select
    a.id, a.team_id, a.actor_type, a.user_id, a.invited_by_actor_id,
    a.display_name, a.avatar_url, a.last_active_at, a.created_at, a.updated_at,
    m.status, tm.role, ag.agent_types, ag.default_agent_type,
    ag.status, ag.default_workspace_id
  from updated_actor a
  left join amux.members m on m.id = a.id
  left join amux.team_members tm on tm.member_id = a.id
  left join amux.agents ag on ag.id = a.id;

  if not found then
    raise exception 'actor profile update is not allowed'
      using errcode = '42501';
  end if;
end;
$$;
