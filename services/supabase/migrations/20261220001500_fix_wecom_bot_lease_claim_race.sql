-- Preserve exactly one successful non-forced first claim for a WeCom bot.

create or replace function amux.claim_wecom_bot_lease(
  p_team_id uuid,
  p_bot_id text,
  p_device_id text,
  p_force boolean default false
)
returns table (
  claimed boolean,
  conflict boolean,
  bot_id text,
  agent_actor_id uuid,
  agent_display_name text,
  device_id text,
  heartbeat_at timestamptz,
  held_by_this_device boolean
)
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth'
as $$
#variable_conflict use_column
declare
  v_caller uuid;
  v_type text;
  v_bot text := btrim(coalesce(p_bot_id, ''));
  v_device text := btrim(coalesce(p_device_id, ''));
  v_row amux.wecom_bot_leases%rowtype;
  v_name text;
begin
  if auth.uid() is null then
    raise exception 'claim_wecom_bot_lease requires an authenticated user'
      using errcode = '42501';
  end if;
  if p_team_id is null or not amux.is_team_member(p_team_id) then
    raise exception 'not a member of this team' using errcode = '42501';
  end if;
  v_caller := amux.current_actor_id_for_team(p_team_id);
  if v_caller is null then
    raise exception 'not a member of this team' using errcode = '42501';
  end if;
  select a.actor_type into v_type from amux.actors a where a.id = v_caller;
  if v_type is distinct from 'agent' then
    raise exception 'only a team agent can claim a WeCom bot lease'
      using errcode = '42501';
  end if;
  if v_bot = '' or char_length(v_bot) > 128 then
    raise exception 'bot_id is required' using errcode = '22023';
  end if;
  if v_device = '' or char_length(v_device) > 128 then
    raise exception 'device_id is required' using errcode = '22023';
  end if;

  -- Test the conflicting row under the upsert lock, including the case where
  -- a concurrent transaction inserted the lease after this claim began.
  insert into amux.wecom_bot_leases as l (
    team_id, bot_id, agent_actor_id, device_id, claimed_at, heartbeat_at
  ) values (
    p_team_id, v_bot, v_caller, v_device, now(), now()
  )
  on conflict (team_id, bot_id) do update
    set agent_actor_id = excluded.agent_actor_id,
        device_id = excluded.device_id,
        claimed_at = case
          when l.agent_actor_id = excluded.agent_actor_id
           and l.device_id = excluded.device_id
          then l.claimed_at
          else now()
        end,
        heartbeat_at = now()
    where coalesce(p_force, false)
       or (l.agent_actor_id = excluded.agent_actor_id and l.device_id = excluded.device_id)
       or not amux.wecom_bot_lease_is_live(l.heartbeat_at)
  returning l.* into v_row;

  claimed := found;
  conflict := not claimed;
  if conflict then
    -- A skipped update still holds the row lock. At READ COMMITTED this
    -- statement sees the committed holder even if the upsert had to wait.
    select l.* into strict v_row
      from amux.wecom_bot_leases l
     where l.team_id = p_team_id and l.bot_id = v_bot;
  end if;

  select a.display_name into v_name from amux.actors a where a.id = v_row.agent_actor_id;
  bot_id := v_row.bot_id;
  agent_actor_id := v_row.agent_actor_id;
  agent_display_name := v_name;
  device_id := v_row.device_id;
  heartbeat_at := v_row.heartbeat_at;
  held_by_this_device := claimed;
  return next;
end;
$$;
