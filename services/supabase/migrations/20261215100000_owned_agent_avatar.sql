-- An agent's owner can change the agent's avatar.
--
-- PATCH /v1/agents/:id has always accepted `avatarUrl`, but
-- update_owned_agent_profile has no avatar argument, so the value was
-- dropped. update_current_actor_profile cannot help either: it only lets a
-- member edit their own row (actor_type = 'member' AND user_id = auth.uid()).
--
-- This is a separate function so that setting only the avatar does not need
-- the display name, and so that existing callers of
-- update_owned_agent_profile, which never send an avatar, cannot clear one.
-- The ownership check is the same as update_owned_agent_profile's.
--
-- The image itself is uploaded by the owner under their own member folder in
-- the `avatars` bucket, which the existing storage policies already allow.
-- No storage policy changes here.

create or replace function amux.update_owned_agent_avatar(p_agent_id uuid, p_avatar_url text)
returns table(agent_id uuid, avatar_url text, updated_at timestamp with time zone)
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth'
as $$
declare
  v_avatar_url text := nullif(btrim(coalesce(p_avatar_url, '')), '');
begin
  if auth.uid() is null then
    raise exception 'update_owned_agent_avatar requires an authenticated user'
      using errcode = '42501';
  end if;

  if v_avatar_url is not null then
    if v_avatar_url !~* '^https?://' then
      raise exception 'avatar url must be http(s)'
        using errcode = '23514';
    end if;
    if length(v_avatar_url) > 2048 then
      raise exception 'avatar url too long (max 2048 characters)'
        using errcode = '22001';
    end if;
  end if;

  if p_agent_id is null or not exists (
    select 1
      from amux.agents ag
     where ag.id = p_agent_id
       and ag.owner_member_id is not null
       and ag.owner_member_id = amux.current_actor_for_agent(p_agent_id)
  ) then
    raise exception 'only agent owner can update agent avatar'
      using errcode = '42501';
  end if;

  update amux.actors a
     set avatar_url = v_avatar_url,
         updated_at = now()
   where a.id = p_agent_id
     and a.actor_type = 'agent';

  return query
  select a.id, a.avatar_url, a.updated_at
    from amux.actors a
   where a.id = p_agent_id;
end;
$$;

revoke all on function amux.update_owned_agent_avatar(uuid, text) from public;
revoke all on function amux.update_owned_agent_avatar(uuid, text) from anon;
grant execute on function amux.update_owned_agent_avatar(uuid, text) to authenticated;
grant execute on function amux.update_owned_agent_avatar(uuid, text) to service_role;
