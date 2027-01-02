-- Approval requests: the trigger message has to be the turn the agent is in.
--
-- amux.approval_resolve_current_turn answers "who asked for this write". The agent
-- names a message; the sender of that message becomes the requester, and the
-- requester's permissions decide what happens.
--
-- It succeeds amux.approval_resolve_trigger, which an older Cloud API keeps
-- calling until it is replaced.
--
-- A message counts only while the agent can still be working on it. Checks 1
-- and 2 are unchanged (the agent is in the session; the message is a member's
-- text message in it). Added or tightened:
--
--   3. it mentions this agent — the same rule the daemon uses to start a turn
--      (messaging.rs, route_session_message_to_runtimes);
--   4. no later member message in the session mentions this agent;
--   5. the agent has not replied since. Only `agent_reply` counts: that row is
--      written once, when a turn ends. Text the agent sends mid-turn with
--      `amuxd session send` has kind `text` and must not end the window;
--   6. it is at most 30 minutes old (was 2 hours). This also bounds a turn
--      that ended without a reply, which leaves no `agent_reply` behind.
--
-- Same arguments and answer. New reasons: agent_not_mentioned,
-- message_superseded, already_answered.
--
-- A new SECURITY INVOKER function, and the older ones stay as they are: on
-- Hangzhou those may still belong to an earlier owner, which the migration
-- role cannot replace (deploy/db-migrate-psql/README.md). service_role, the
-- only caller, already holds every privilege used here.
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

create function amux.approval_resolve_current_turn(
  p_team_id uuid, p_agent_actor_id uuid, p_session_id uuid, p_message_id uuid
) returns table (user_id uuid, actor_id uuid, reason text)
language plpgsql stable
set search_path to 'public', 'amux' as $$
declare
  v_msg record;
  v_agent text := p_agent_actor_id::text;
begin
  if not exists (
    select 1
      from amux.sessions s
      join amux.session_participants sp on sp.session_id = s.id
      join amux.actors a on a.id = sp.actor_id
     where s.id = p_session_id and s.team_id = p_team_id
       and a.id = p_agent_actor_id and a.actor_type = 'agent'
  ) then
    return query select null::uuid, null::uuid, 'agent_not_in_session'::text;
    return;
  end if;

  select m.id, m.created_at, m.metadata,
         a.id as sender_id, a.user_id as sender_user, a.actor_type
    into v_msg
    from amux.messages m
    join amux.actors a on a.id = m.sender_actor_id
   where m.id = p_message_id and m.session_id = p_session_id and m.team_id = p_team_id
     and m.kind = 'text';
  if not found then
    return query select null::uuid, null::uuid, 'message_not_found'::text;
    return;
  end if;
  if v_msg.created_at < now() - interval '30 minutes' then
    return query select null::uuid, null::uuid, 'message_too_old'::text;
    return;
  end if;
  if v_msg.actor_type <> 'member' or v_msg.sender_user is null then
    return query select null::uuid, null::uuid, 'sender_not_member'::text;
    return;
  end if;

  -- Only a list counts, as in the daemon. `?` alone would also match a bare
  -- string equal to the id.
  if not coalesce(
    jsonb_typeof(v_msg.metadata -> 'mention_actor_ids') = 'array'
      and (v_msg.metadata -> 'mention_actor_ids') ? v_agent, false) then
    return query select null::uuid, null::uuid, 'agent_not_mentioned'::text;
    return;
  end if;

  if exists (
    select 1
      from amux.messages m
      join amux.actors a on a.id = m.sender_actor_id
     where m.session_id = p_session_id and m.team_id = p_team_id
       and m.kind = 'text'
       and a.actor_type = 'member'
       and jsonb_typeof(m.metadata -> 'mention_actor_ids') = 'array'
       and (m.metadata -> 'mention_actor_ids') ? v_agent
       and (m.created_at, m.id) > (v_msg.created_at, v_msg.id)
  ) then
    return query select null::uuid, null::uuid, 'message_superseded'::text;
    return;
  end if;

  if exists (
    select 1
      from amux.messages m
     where m.session_id = p_session_id and m.team_id = p_team_id
       and m.kind = 'agent_reply'
       and m.sender_actor_id = p_agent_actor_id
       and m.created_at > v_msg.created_at
  ) then
    return query select null::uuid, null::uuid, 'already_answered'::text;
    return;
  end if;

  return query select v_msg.sender_user, v_msg.sender_id, null::text;
end;
$$;

revoke all on function amux.approval_resolve_current_turn(uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function amux.approval_resolve_current_turn(uuid, uuid, uuid, uuid) to service_role;
