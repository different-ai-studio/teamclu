-- mark-viewed used to write last_read_message_id blindly. Live AGENT_REPLY
-- ids are published on MQTT before the row is persisted, so the FK
-- session_read_markers_last_read_message_id_fkey raised 23503 and Cloud API
-- returned 500. Unread is derived from last_read_at, so an unknown id must
-- still mark the session viewed.
--
-- A missing or other-session id is ignored: last_read_at advances, and an
-- existing last_read_message_id is kept. Explicit null still clears the pin.

CREATE OR REPLACE FUNCTION amux.mark_current_actor_session_viewed(
  p_session_id uuid,
  p_last_read_message_id uuid DEFAULT NULL::uuid
) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'amux', 'public', 'app'
    AS $$
declare
  v_team_id uuid;
  v_actor_id uuid;
  v_message_id uuid;
  v_keep_previous boolean := false;
begin
  select s.team_id into v_team_id
  from amux.sessions s
  where s.id = p_session_id;

  if v_team_id is null then
    raise exception 'session not found' using errcode = '23503';
  end if;

  v_actor_id := amux.current_actor_id_for_team(v_team_id);

  if v_actor_id is null then
    raise exception 'no current actor' using errcode = '42501';
  end if;

  if not amux.is_session_participant(p_session_id) then
    raise exception 'not a session participant' using errcode = '42501';
  end if;

  v_message_id := p_last_read_message_id;
  if v_message_id is not null
     and not exists (
       select 1
       from amux.messages m
       where m.id = v_message_id
         and m.session_id = p_session_id
     ) then
    v_keep_previous := true;
    v_message_id := null;
  end if;

  insert into amux.session_read_markers (
    session_id,
    team_id,
    actor_id,
    last_read_at,
    last_read_message_id
  )
  values (
    p_session_id,
    v_team_id,
    v_actor_id,
    now(),
    v_message_id
  )
  on conflict (session_id, actor_id)
  do update set
    last_read_at = excluded.last_read_at,
    last_read_message_id = case
      when v_keep_previous then amux.session_read_markers.last_read_message_id
      else excluded.last_read_message_id
    end;
end;
$$;
