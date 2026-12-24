-- Exclusive WeCom bot leases (#2543).
--
-- WeCom accepts more than one long connection for the same bot_id and then
-- splits inbound messages across them. Channel config lives on each daemon,
-- so two machines in one team could both connect the same bot with no
-- platform check. This table is the team-wide holder: one live lease per
-- (team, bot_id). A lease is live while heartbeat_at is within 3 minutes.
--
-- Writes go through SECURITY DEFINER RPCs so a claim is atomic. Members and
-- agents may read who currently holds a bot.

create table if not exists amux.wecom_bot_leases (
  team_id uuid not null references amux.teams(id) on delete cascade,
  bot_id text not null,
  agent_actor_id uuid not null references amux.actors(id) on delete cascade,
  device_id text not null,
  claimed_at timestamptz not null default now(),
  heartbeat_at timestamptz not null default now(),
  primary key (team_id, bot_id),
  constraint wecom_bot_leases_bot_id_len
    check (char_length(btrim(bot_id)) between 1 and 128),
  constraint wecom_bot_leases_device_id_len
    check (char_length(btrim(device_id)) between 1 and 128)
);

create index if not exists idx_wecom_bot_leases_agent
  on amux.wecom_bot_leases (agent_actor_id);

create index if not exists idx_wecom_bot_leases_heartbeat
  on amux.wecom_bot_leases (heartbeat_at);

alter table amux.wecom_bot_leases enable row level security;

drop policy if exists wecom_bot_leases_select_if_member on amux.wecom_bot_leases;
create policy wecom_bot_leases_select_if_member
  on amux.wecom_bot_leases
  for select using (amux.is_team_member(team_id));

grant select on amux.wecom_bot_leases to authenticated;
revoke insert, update, delete on amux.wecom_bot_leases from authenticated;
revoke all on amux.wecom_bot_leases from anon;

create or replace function amux.wecom_bot_lease_ttl()
returns interval
language sql
immutable
as $$
  select interval '3 minutes';
$$;

create or replace function amux.wecom_bot_lease_is_live(p_heartbeat_at timestamptz)
returns boolean
language sql
stable
as $$
  select p_heartbeat_at is not null
     and p_heartbeat_at > now() - amux.wecom_bot_lease_ttl();
$$;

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
  v_live boolean;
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

  select * into v_row
    from amux.wecom_bot_leases l
   where l.team_id = p_team_id and l.bot_id = v_bot
   for update;

  v_live := found and amux.wecom_bot_lease_is_live(v_row.heartbeat_at);

  if v_live
     and not (v_row.agent_actor_id = v_caller and v_row.device_id = v_device)
     and not coalesce(p_force, false) then
    select a.display_name into v_name from amux.actors a where a.id = v_row.agent_actor_id;
    claimed := false;
    conflict := true;
    bot_id := v_row.bot_id;
    agent_actor_id := v_row.agent_actor_id;
    agent_display_name := v_name;
    device_id := v_row.device_id;
    heartbeat_at := v_row.heartbeat_at;
    held_by_this_device := false;
    return next;
    return;
  end if;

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
        heartbeat_at = now();

  select a.display_name into v_name from amux.actors a where a.id = v_caller;
  claimed := true;
  conflict := false;
  bot_id := v_bot;
  agent_actor_id := v_caller;
  agent_display_name := v_name;
  device_id := v_device;
  heartbeat_at := now();
  held_by_this_device := true;
  return next;
end;
$$;

create or replace function amux.release_wecom_bot_lease(
  p_team_id uuid,
  p_bot_id text,
  p_device_id text
)
returns boolean
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth'
as $$
declare
  v_caller uuid;
  v_bot text := btrim(coalesce(p_bot_id, ''));
  v_device text := btrim(coalesce(p_device_id, ''));
  v_deleted int;
begin
  if auth.uid() is null then
    raise exception 'release_wecom_bot_lease requires an authenticated user'
      using errcode = '42501';
  end if;
  if p_team_id is null or not amux.is_team_member(p_team_id) then
    raise exception 'not a member of this team' using errcode = '42501';
  end if;
  v_caller := amux.current_actor_id_for_team(p_team_id);
  if v_caller is null then
    raise exception 'not a member of this team' using errcode = '42501';
  end if;

  delete from amux.wecom_bot_leases l
   where l.team_id = p_team_id
     and l.bot_id = v_bot
     and l.agent_actor_id = v_caller
     and l.device_id = v_device;
  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end;
$$;

create or replace function amux.heartbeat_wecom_bot_leases(
  p_team_id uuid,
  p_device_id text,
  p_bot_ids text[]
)
returns table (
  bot_id text,
  held_by_this_device boolean,
  agent_actor_id uuid,
  agent_display_name text,
  device_id text,
  heartbeat_at timestamptz,
  live boolean
)
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth'
as $$
#variable_conflict use_column
declare
  v_caller uuid;
  v_type text;
  v_device text := btrim(coalesce(p_device_id, ''));
  v_bot text;
begin
  if auth.uid() is null then
    raise exception 'heartbeat_wecom_bot_leases requires an authenticated user'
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
    raise exception 'only a team agent can heartbeat a WeCom bot lease'
      using errcode = '42501';
  end if;
  if v_device = '' then
    raise exception 'device_id is required' using errcode = '22023';
  end if;

  if p_bot_ids is not null then
    foreach v_bot in array p_bot_ids loop
      v_bot := btrim(coalesce(v_bot, ''));
      if v_bot = '' then
        continue;
      end if;
      update amux.wecom_bot_leases l
         set heartbeat_at = now()
       where l.team_id = p_team_id
         and l.bot_id = v_bot
         and l.agent_actor_id = v_caller
         and l.device_id = v_device;
    end loop;
  end if;

  return query
  select
    l.bot_id,
    (l.agent_actor_id = v_caller and l.device_id = v_device
      and amux.wecom_bot_lease_is_live(l.heartbeat_at)) as held_by_this_device,
    l.agent_actor_id,
    a.display_name,
    l.device_id,
    l.heartbeat_at,
    amux.wecom_bot_lease_is_live(l.heartbeat_at) as live
  from amux.wecom_bot_leases l
  left join amux.actors a on a.id = l.agent_actor_id
  where l.team_id = p_team_id
    and (p_bot_ids is null or l.bot_id = any (p_bot_ids));
end;
$$;

create or replace function amux.list_wecom_bot_leases(p_team_id uuid)
returns table (
  bot_id text,
  agent_actor_id uuid,
  agent_display_name text,
  device_id text,
  claimed_at timestamptz,
  heartbeat_at timestamptz,
  live boolean
)
language plpgsql
stable
security definer
set search_path to 'amux', 'public', 'auth'
as $$
#variable_conflict use_column
begin
  if auth.uid() is null then
    raise exception 'list_wecom_bot_leases requires an authenticated user'
      using errcode = '42501';
  end if;
  if p_team_id is null or not amux.is_team_member(p_team_id) then
    raise exception 'not a member of this team' using errcode = '42501';
  end if;

  return query
  select
    l.bot_id,
    l.agent_actor_id,
    a.display_name,
    l.device_id,
    l.claimed_at,
    l.heartbeat_at,
    amux.wecom_bot_lease_is_live(l.heartbeat_at) as live
  from amux.wecom_bot_leases l
  left join amux.actors a on a.id = l.agent_actor_id
  where l.team_id = p_team_id
  order by l.bot_id;
end;
$$;

revoke all on function amux.wecom_bot_lease_ttl() from public;
revoke all on function amux.wecom_bot_lease_is_live(timestamptz) from public;
revoke all on function amux.claim_wecom_bot_lease(uuid, text, text, boolean) from public;
revoke all on function amux.release_wecom_bot_lease(uuid, text, text) from public;
revoke all on function amux.heartbeat_wecom_bot_leases(uuid, text, text[]) from public;
revoke all on function amux.list_wecom_bot_leases(uuid) from public;

grant execute on function amux.claim_wecom_bot_lease(uuid, text, text, boolean) to authenticated;
grant execute on function amux.release_wecom_bot_lease(uuid, text, text) to authenticated;
grant execute on function amux.heartbeat_wecom_bot_leases(uuid, text, text[]) to authenticated;
grant execute on function amux.list_wecom_bot_leases(uuid) to authenticated;
grant execute on function amux.claim_wecom_bot_lease(uuid, text, text, boolean) to service_role;
grant execute on function amux.release_wecom_bot_lease(uuid, text, text) to service_role;
grant execute on function amux.heartbeat_wecom_bot_leases(uuid, text, text[]) to service_role;
grant execute on function amux.list_wecom_bot_leases(uuid) to service_role;
