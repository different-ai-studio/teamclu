-- Exclusive WeCom bot leases: a second agent cannot claim a live bot unless
-- it forces, the holder can renew, and an expired lease can be taken.
begin;

create or replace function pg_temp.as_user(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
                     json_build_object('sub', p_user::text, 'role', 'authenticated')::text,
                     true);
  perform set_config('role', 'authenticated', true);
end;
$$;

do $$
declare
  v_team        uuid := gen_random_uuid();
  v_alice_uid   uuid := gen_random_uuid();
  v_bob_uid     uuid := gen_random_uuid();
  v_alice_mem   uuid := gen_random_uuid();
  v_bob_mem     uuid := gen_random_uuid();
  v_agent_a     uuid := gen_random_uuid();
  v_agent_b     uuid := gen_random_uuid();
  v_agent_a_uid uuid := gen_random_uuid();
  v_agent_b_uid uuid := gen_random_uuid();
  v_claimed     boolean;
  v_conflict    boolean;
  v_holder      uuid;
  v_device      text;
  v_live        boolean;
  v_n           int;
begin
  insert into auth.users (id, email, aud, role, instance_id, is_anonymous)
  values
    (v_alice_uid, 'alice-wecom-lease@amux.test', 'authenticated', 'authenticated',
     '00000000-0000-0000-0000-000000000000', false),
    (v_bob_uid, 'bob-wecom-lease@amux.test', 'authenticated', 'authenticated',
     '00000000-0000-0000-0000-000000000000', false),
    (v_agent_a_uid, 'agent-a-wecom-lease@amux.test', 'authenticated', 'authenticated',
     '00000000-0000-0000-0000-000000000000', false),
    (v_agent_b_uid, 'agent-b-wecom-lease@amux.test', 'authenticated', 'authenticated',
     '00000000-0000-0000-0000-000000000000', false);

  insert into amux.teams (id, slug, name)
  values (v_team, 'wecom-lease-' || left(v_team::text, 8), 'WeCom Lease');

  insert into amux.actors (id, team_id, actor_type, display_name, user_id)
  values
    (v_alice_mem, v_team, 'member', 'Alice', v_alice_uid),
    (v_bob_mem, v_team, 'member', 'Bob', v_bob_uid),
    (v_agent_a, v_team, 'agent', 'Agent A', v_agent_a_uid),
    (v_agent_b, v_team, 'agent', 'Agent B', v_agent_b_uid);

  insert into amux.members (id, status)
  values (v_alice_mem, 'active'), (v_bob_mem, 'active');

  insert into amux.team_members (team_id, member_id, role)
  values (v_team, v_alice_mem, 'owner'), (v_team, v_bob_mem, 'member');

  insert into amux.agents (id, status, owner_member_id, device_id, team_id)
  values
    (v_agent_a, 'active', v_alice_mem, 'device-a', v_team),
    (v_agent_b, 'active', v_bob_mem, 'device-b', v_team);

  -- Agent A claims the bot.
  perform pg_temp.as_user(v_agent_a_uid);
  select c.claimed, c.conflict, c.agent_actor_id, c.device_id
    into v_claimed, v_conflict, v_holder, v_device
    from amux.claim_wecom_bot_lease(v_team, 'bot-shared', 'device-a', false) c;
  if v_claimed is not true or v_conflict is not false or v_holder is distinct from v_agent_a then
    raise exception 'agent A should claim a free bot, got claimed=% conflict=% holder=%',
      v_claimed, v_conflict, v_holder;
  end if;

  -- Agent B is refused while A's lease is live.
  perform pg_temp.as_user(v_agent_b_uid);
  select c.claimed, c.conflict, c.agent_actor_id, c.device_id
    into v_claimed, v_conflict, v_holder, v_device
    from amux.claim_wecom_bot_lease(v_team, 'bot-shared', 'device-b', false) c;
  if v_claimed is not false or v_conflict is not true or v_holder is distinct from v_agent_a then
    raise exception 'agent B should be refused, got claimed=% conflict=% holder=%',
      v_claimed, v_conflict, v_holder;
  end if;

  -- Force takes over.
  select c.claimed, c.conflict, c.agent_actor_id, c.device_id
    into v_claimed, v_conflict, v_holder, v_device
    from amux.claim_wecom_bot_lease(v_team, 'bot-shared', 'device-b', true) c;
  if v_claimed is not true or v_holder is distinct from v_agent_b or v_device is distinct from 'device-b' then
    raise exception 'force should move the lease to agent B, got claimed=% holder=% device=%',
      v_claimed, v_holder, v_device;
  end if;

  -- A heartbeat from the previous holder reports the lease as lost.
  perform pg_temp.as_user(v_agent_a_uid);
  select h.held_by_this_device into v_claimed
    from amux.heartbeat_wecom_bot_leases(v_team, 'device-a', array['bot-shared']) h;
  if v_claimed is not false then
    raise exception 'previous holder should see held_by_this_device=false';
  end if;

  -- Expire B's lease and let A reclaim without force. The authenticated
  -- role can only SELECT this table; writes go through the RPCs.
  reset role;
  update amux.wecom_bot_leases
     set heartbeat_at = now() - interval '10 minutes'
   where team_id = v_team and bot_id = 'bot-shared';
  perform pg_temp.as_user(v_agent_a_uid);
  select c.claimed, c.conflict, c.agent_actor_id
    into v_claimed, v_conflict, v_holder
    from amux.claim_wecom_bot_lease(v_team, 'bot-shared', 'device-a', false) c;
  if v_claimed is not true or v_holder is distinct from v_agent_a then
    raise exception 'expired lease should be claimable, got claimed=% holder=%',
      v_claimed, v_holder;
  end if;

  -- A member can list who holds the bot.
  perform pg_temp.as_user(v_alice_uid);
  select count(*) into v_n from amux.list_wecom_bot_leases(v_team);
  if v_n <> 1 then
    raise exception 'member list should see 1 lease, got %', v_n;
  end if;
  select l.live into v_live from amux.list_wecom_bot_leases(v_team) l;
  if v_live is not true then
    raise exception 'fresh lease should be live';
  end if;

  -- Holder can release.
  perform pg_temp.as_user(v_agent_a_uid);
  if amux.release_wecom_bot_lease(v_team, 'bot-shared', 'device-a') is not true then
    raise exception 'holder release should succeed';
  end if;
  perform pg_temp.as_user(v_alice_uid);
  select count(*) into v_n from amux.list_wecom_bot_leases(v_team);
  if v_n <> 0 then
    raise exception 'released lease should disappear, got %', v_n;
  end if;
end;
$$;

rollback;
