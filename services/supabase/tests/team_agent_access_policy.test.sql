-- team_agent_access_policy.test.sql
--
-- Team agent use policy (everyone | restricted), member and org-role grants,
-- the judgment amux.effective_agent_permission, and the RPCs built on it
-- (docs/specs/2026-12-18-team-agent-access-by-member-and-role-design.md).
--
-- Run via:
--   cd services/supabase/tests && ./run.sh team_agent_access_policy.test.sql

begin;

select plan(122);

create or replace function pg_temp.as_user(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_user::text, 'role', 'authenticated')::text,
    true);
  perform set_config('role', 'authenticated', true);
end;
$$;

create temporary table fx (key text primary key, id uuid not null) on commit drop;
grant select on fx to anon, authenticated, service_role;

create or replace function pg_temp.fx(p_key text)
returns uuid language sql stable as $$
  select id from fx where key = p_key
$$;

create or replace function pg_temp.perm(p_agent text, p_actor text)
returns text language sql stable as $$
  select amux.check_agent_permission(pg_temp.fx(p_agent), pg_temp.fx(p_actor))
$$;

-- ── Fixtures ────────────────────────────────────────────────────────────────
-- Org O owns team T. Every member actor below is in T unless noted; the u_*
-- auth user and the m_* member actor share a suffix. Agent B is restricted,
-- E is open to everyone, P is personal. A1/A2/A3 are agents used as senders.
do $$
declare
  v_org uuid := gen_random_uuid();
  v_org2 uuid := gen_random_uuid();
  v_team uuid := gen_random_uuid();
  v_team2 uuid := gen_random_uuid();
  v_key text;
  v_user uuid;
  v_actor uuid;
  v_sales uuid := gen_random_uuid();
  v_ops uuid := gen_random_uuid();
  v_dormant uuid := gen_random_uuid();
  v_foreign uuid := gen_random_uuid();
  v_lonely uuid := gen_random_uuid();
begin
  insert into public.orgs (id, name) values (v_org, 'Agent Access Org'), (v_org2, 'Agent Access Other Org');
  insert into amux.teams (id, slug, name, oid) values
    (v_team, 'agent-access-' || v_team::text, 'Agent Access', v_org),
    (v_team2, 'agent-access-2-' || v_team2::text, 'Agent Access 2', v_org);
  insert into fx values ('org', v_org), ('team', v_team), ('team2', v_team2);

  insert into public.roles (id, org_id, code, name) values
    (v_sales, v_org, 'sales', 'Sales'),
    (v_ops, v_org, 'ops', 'Ops'),
    (v_dormant, v_org, 'dormant', 'Dormant'),
    (v_lonely, v_org, 'lonely', 'Lonely'),
    (v_foreign, v_org2, 'foreign', 'Foreign');
  insert into fx values
    ('sales', v_sales), ('ops', v_ops), ('dormant', v_dormant), ('lonely', v_lonely), ('foreign', v_foreign);
  insert into fx select r.code || '_role', r.id from public.roles r where r.org_id = v_org and r.is_system;

  foreach v_key in array array[
    'owner', 'orgadmin', 'aowner', 'prompt', 'admin', 'view', 'sales', 'ops',
    'mixed', 'expired', 'inactive', 'store', 'deleted', 'dormant', 'plain',
    'disabled', 'other'
  ] loop
    v_user := gen_random_uuid();
    v_actor := gen_random_uuid();
    insert into auth.users (id, email, aud, role, instance_id)
    values (v_user, 'agent-access-' || v_key || '-' || v_user::text || '@amux.test',
            'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');
    insert into amux.actors (id, team_id, actor_type, display_name, user_id)
    values (v_actor, case v_key when 'other' then v_team2 else v_team end, 'member', 'M ' || v_key, v_user);
    insert into amux.members (id, status)
    values (v_actor, case v_key when 'disabled' then 'disabled' else 'active' end);
    insert into fx values ('u_' || v_key, v_user), ('m_' || v_key, v_actor);
    insert into amux.org_roles_users (user_id, role_id, org_id, status, store_id, expires_at, deleted_at)
    values (v_user, pg_temp.fx('member_role'), v_org, 'active', null, null, null);
  end loop;

  insert into amux.org_roles_users (user_id, role_id, org_id, status, store_id, expires_at, deleted_at) values
    (pg_temp.fx('u_owner'), pg_temp.fx('owner_role'), v_org, 'active', null, null, null),
    (pg_temp.fx('u_orgadmin'), pg_temp.fx('admin_role'), v_org, 'active', null, null, null),
    (pg_temp.fx('u_sales'), v_sales, v_org, 'active', null, null, null),
    (pg_temp.fx('u_ops'), v_ops, v_org, 'active', null, null, null),
    (pg_temp.fx('u_mixed'), v_ops, v_org, 'active', null, null, null),
    (pg_temp.fx('u_expired'), v_sales, v_org, 'active', null, now() - interval '1 day', null),
    (pg_temp.fx('u_inactive'), v_sales, v_org, 'inactive', null, null, null),
    (pg_temp.fx('u_store'), v_sales, v_org, 'active', gen_random_uuid(), null, null),
    (pg_temp.fx('u_deleted'), v_sales, v_org, 'active', null, null, now()),
    (pg_temp.fx('u_dormant'), v_dormant, v_org, 'active', null, null, null);

  -- An external channel sender seated in T.
  v_actor := gen_random_uuid();
  insert into amux.actors (id, team_id, actor_type, display_name, source, source_id)
  values (v_actor, v_team, 'external', 'WeCom guest', 'wecom', 'guest-1');
  insert into fx values ('ext', v_actor);

  -- Agents. A3 has its own auth user, to call RPCs as an agent.
  foreach v_key in array array['B', 'E', 'P', 'A1', 'A2', 'A3'] loop
    v_actor := gen_random_uuid();
    v_user := null;
    if v_key = 'A3' then
      v_user := gen_random_uuid();
      insert into auth.users (id, email, aud, role, instance_id)
      values (v_user, 'agent-access-a3-' || v_user::text || '@amux.test',
              'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');
      insert into fx values ('u_A3', v_user);
    end if;
    insert into amux.actors (id, team_id, actor_type, display_name, user_id)
    values (v_actor, v_team, 'agent', 'Agent ' || v_key, v_user);
    insert into fx values (v_key, v_actor);
  end loop;

  insert into amux.agents (id, owner_member_id, visibility, use_policy, status) values
    (pg_temp.fx('B'), pg_temp.fx('m_aowner'), 'team', 'restricted', 'active'),
    (pg_temp.fx('A1'), pg_temp.fx('m_plain'), 'team', 'everyone', 'active'),
    (pg_temp.fx('A2'), pg_temp.fx('m_prompt'), 'personal', 'everyone', 'active'),
    (pg_temp.fx('A3'), pg_temp.fx('m_aowner'), 'personal', 'everyone', 'active');
  -- E and P take the column defaults.
  insert into amux.agents (id, owner_member_id, visibility, status) values
    (pg_temp.fx('E'), pg_temp.fx('m_aowner'), 'team', 'active'),
    (pg_temp.fx('P'), pg_temp.fx('m_aowner'), 'personal', 'active');

  insert into amux.agent_member_access (agent_id, member_id, permission_level, granted_by_member_id) values
    (pg_temp.fx('B'), pg_temp.fx('m_aowner'), 'admin', pg_temp.fx('m_aowner')),
    (pg_temp.fx('B'), pg_temp.fx('m_prompt'), 'prompt', pg_temp.fx('m_aowner')),
    (pg_temp.fx('B'), pg_temp.fx('m_admin'), 'admin', pg_temp.fx('m_aowner')),
    (pg_temp.fx('B'), pg_temp.fx('m_view'), 'view', pg_temp.fx('m_aowner')),
    (pg_temp.fx('B'), pg_temp.fx('m_disabled'), 'prompt', pg_temp.fx('m_aowner')),
    (pg_temp.fx('B'), pg_temp.fx('m_mixed'), 'prompt', pg_temp.fx('m_aowner')),
    (pg_temp.fx('E'), pg_temp.fx('m_admin'), 'admin', pg_temp.fx('m_aowner')),
    (pg_temp.fx('P'), pg_temp.fx('m_prompt'), 'prompt', pg_temp.fx('m_aowner'));

  insert into amux.agent_role_access (agent_id, role_id, permission_level, granted_by) values
    (pg_temp.fx('B'), v_sales, 'prompt', pg_temp.fx('m_aowner')),
    (pg_temp.fx('B'), v_ops, 'admin', pg_temp.fx('m_aowner')),
    (pg_temp.fx('B'), v_dormant, 'prompt', pg_temp.fx('m_aowner')),
    (pg_temp.fx('E'), v_lonely, 'prompt', pg_temp.fx('m_aowner'));

  update public.roles set status = 'inactive' where id = v_dormant;
end $$;

-- ── Schema and table access ─────────────────────────────────────────────────
select has_column('amux', 'agents', 'use_policy', 'agents.use_policy exists');

select is(
  (select use_policy from amux.agents where id = pg_temp.fx('E')),
  'everyone',
  'a team agent defaults to everyone'
);

select throws_ok(
  $$ update amux.agents set use_policy = 'nobody' where id = pg_temp.fx('E') $$,
  '23514', null,
  'use_policy only accepts everyone or restricted'
);

select throws_ok(
  $$ insert into amux.agent_role_access (agent_id, role_id, permission_level)
     values (pg_temp.fx('E'), pg_temp.fx('foreign'), 'prompt') $$,
  '23514', null,
  'a role from another org cannot be granted on the agent'
);

select throws_ok(
  $$ insert into amux.agent_role_access (agent_id, role_id, permission_level)
     values (pg_temp.fx('E'), pg_temp.fx('sales'), 'view') $$,
  '23514', null,
  'agent_role_access only stores prompt or admin'
);

select throws_ok(
  $$ delete from public.roles where id = pg_temp.fx('lonely') $$,
  '23503', null,
  'a role still granted on an agent cannot be deleted, even with no holders'
);

select pg_temp.as_user(pg_temp.fx('u_aowner'));

select throws_ok(
  $$ select count(*) from amux.agent_role_access $$,
  '42501', null,
  'authenticated cannot read agent_role_access directly'
);

select throws_ok(
  $$ insert into amux.agent_role_access (agent_id, role_id, permission_level)
     values (pg_temp.fx('E'), pg_temp.fx('sales'), 'prompt') $$,
  '42501', null,
  'authenticated cannot write agent_role_access directly'
);

reset role;

-- ── Judgment on the restricted agent B ──────────────────────────────────────
select is(pg_temp.perm('B', 'm_aowner'), 'admin', 'agent owner is admin');
select is(pg_temp.perm('B', 'B'), 'admin', 'the agent itself is admin');
select is(pg_temp.perm('B', 'm_prompt'), 'prompt', 'explicit prompt grant gives prompt');
select is(pg_temp.perm('B', 'm_admin'), 'admin', 'explicit admin grant gives admin');
select is(pg_temp.perm('B', 'm_view'), null, 'a legacy view row gives no use');
select is(pg_temp.perm('B', 'm_sales'), 'prompt', 'a granted org role gives prompt');
select is(pg_temp.perm('B', 'm_ops'), 'admin', 'a role granted admin gives admin');
select is(pg_temp.perm('B', 'm_mixed'), 'admin', 'the highest level across member and role grants wins');
select is(pg_temp.perm('B', 'm_expired'), null, 'an expired role binding does not count');
select is(pg_temp.perm('B', 'm_inactive'), null, 'an inactive role binding does not count');
select is(pg_temp.perm('B', 'm_store'), null, 'a store-scoped role binding does not count');
select is(pg_temp.perm('B', 'm_deleted'), null, 'a deleted role binding does not count');
select is(pg_temp.perm('B', 'm_dormant'), null, 'an inactive role does not count');
select is(pg_temp.perm('B', 'm_owner'), 'prompt', 'org owner can always use a restricted agent');
select is(pg_temp.perm('B', 'm_orgadmin'), null, 'org admin gets no use from the admin role');
select is(pg_temp.perm('B', 'm_plain'), null, 'an ungranted member cannot use a restricted agent');
select is(pg_temp.perm('B', 'm_disabled'), null, 'a disabled member cannot use it despite a grant');
select is(pg_temp.perm('B', 'm_other'), null, 'a member of another team cannot use it');
select is(pg_temp.perm('B', 'ext'), null, 'an external actor is not a member');

-- ── Judgment on E (everyone) and P (personal) ───────────────────────────────
select is(pg_temp.perm('E', 'm_plain'), 'prompt', 'everyone: any team member can use it');
select is(pg_temp.perm('E', 'm_orgadmin'), 'prompt', 'everyone: org admin can use it like any member');
select is(pg_temp.perm('E', 'm_admin'), 'admin', 'everyone: an explicit admin grant still gives admin');
select is(pg_temp.perm('E', 'm_other'), null, 'everyone means this team, not other teams');
select is(pg_temp.perm('P', 'm_aowner'), 'admin', 'personal: owner is admin');
select is(pg_temp.perm('P', 'm_prompt'), null, 'personal: a kept grant gives no use');
select is(pg_temp.perm('P', 'm_owner'), null, 'personal: org owner gets no use');

-- ── An agent sender is judged as its owner (D7) ─────────────────────────────
select is(pg_temp.perm('B', 'A1'), null, 'an agent whose owner cannot use B cannot use B');
select is(pg_temp.perm('B', 'A2'), 'prompt', 'an agent whose owner can use B gets the owner''s level');
select is(pg_temp.perm('B', 'A3'), 'admin', 'an agent with the same owner as B is admin');

-- ── agents_not_permitted (the FC batch check) ───────────────────────────────
select is(
  amux.agents_not_permitted(pg_temp.fx('A1'),
    array[pg_temp.fx('B'), pg_temp.fx('E'), pg_temp.fx('P'), pg_temp.fx('m_plain')]),
  array[pg_temp.fx('B')],
  'agents_not_permitted returns only the restricted team agent the sender cannot use'
);
select is(
  amux.agents_not_permitted(pg_temp.fx('A2'), array[pg_temp.fx('B')]),
  '{}'::uuid[],
  'agents_not_permitted is empty for an agent whose owner may use the target'
);
select is(
  amux.agents_not_permitted(pg_temp.fx('m_plain'), array[pg_temp.fx('B')]),
  array[pg_temp.fx('B')],
  'agents_not_permitted flags an ungranted member'
);
select is(
  amux.agents_not_permitted(pg_temp.fx('ext'), array[pg_temp.fx('B')]),
  '{}'::uuid[],
  'external senders are not judged'
);
select is(
  amux.agents_not_permitted(null, array[pg_temp.fx('B')]),
  '{}'::uuid[],
  'a message with no sender (App identity) is not judged'
);

-- ── Who may ask about a level ───────────────────────────────────────────────
select pg_temp.as_user(pg_temp.fx('u_plain'));
select is(
  amux.check_agent_permission(pg_temp.fx('B'), pg_temp.fx('m_sales')),
  null,
  'a member cannot learn a teammate''s level on a restricted agent'
);
select is(
  amux.check_agent_permission(pg_temp.fx('E'), pg_temp.fx('m_plain')),
  'prompt',
  'a member can learn their own level'
);
select throws_ok(
  $$ select amux.agents_not_permitted(pg_temp.fx('m_sales'), array[pg_temp.fx('B')]) $$,
  '42501', null,
  'a member cannot batch-check on behalf of a teammate'
);
select is(
  amux.agents_not_permitted(pg_temp.fx('A1'), array[pg_temp.fx('B')]),
  array[pg_temp.fx('B')],
  'an owner can check on behalf of their own agent'
);
-- A privilege check, not throws_ok: calling a function without EXECUTE inside
-- throws_ok crashes the Supabase Postgres image's backend.
select ok(
  not has_function_privilege('authenticated', 'amux.effective_agent_permission(uuid, uuid)', 'execute'),
  'authenticated cannot call the judgment directly'
);
select pg_temp.as_user(pg_temp.fx('u_A3'));
select is(
  amux.check_agent_permission(pg_temp.fx('B'), pg_temp.fx('m_sales')),
  'prompt',
  'an agent token can judge a sender'
);
select pg_temp.as_user(pg_temp.fx('u_other'));
select is(
  amux.check_agent_permission(pg_temp.fx('E'), pg_temp.fx('m_plain')),
  null,
  'a caller outside the team gets no answer'
);
select pg_temp.as_user(pg_temp.fx('u_orgadmin'));
select is(
  amux.check_agent_permission(pg_temp.fx('B'), pg_temp.fx('m_sales')),
  'prompt',
  'a manager can read any member''s level'
);
reset role;

-- ── can_prompt_agent (caller-relative) ──────────────────────────────────────
select pg_temp.as_user(pg_temp.fx('u_sales'));
select ok(amux.can_prompt_agent(pg_temp.fx('B')), 'role holder can prompt B immediately');
select pg_temp.as_user(pg_temp.fx('u_plain'));
select ok(not amux.can_prompt_agent(pg_temp.fx('B')), 'ungranted member cannot prompt B');
select pg_temp.as_user(pg_temp.fx('u_owner'));
select ok(amux.can_prompt_agent(pg_temp.fx('B')), 'org owner can prompt B without any rule');

-- ── list_connected_agents hides what the caller cannot use (D5) ─────────────
select pg_temp.as_user(pg_temp.fx('u_plain'));
select ok(
  not exists (select 1 from amux.list_connected_agents(pg_temp.fx('team')) l where l.agent_id = pg_temp.fx('B'))
  and exists (select 1 from amux.list_connected_agents(pg_temp.fx('team')) l
               where l.agent_id = pg_temp.fx('E') and l.permission_level = 'prompt' and not l.can_manage),
  'ungranted member sees E (prompt, cannot manage) but not B'
);

select pg_temp.as_user(pg_temp.fx('u_sales'));
select ok(
  exists (select 1 from amux.list_connected_agents(pg_temp.fx('team')) l
           where l.agent_id = pg_temp.fx('B') and l.permission_level = 'prompt' and not l.can_manage),
  'role holder sees B at prompt and cannot manage it'
);

select pg_temp.as_user(pg_temp.fx('u_ops'));
select ok(
  exists (select 1 from amux.list_connected_agents(pg_temp.fx('team')) l
           where l.agent_id = pg_temp.fx('B') and l.permission_level = 'admin' and l.can_manage),
  'role admin sees B at admin and can manage it'
);

select pg_temp.as_user(pg_temp.fx('u_orgadmin'));
select ok(
  not exists (select 1 from amux.list_connected_agents(pg_temp.fx('team')) l where l.agent_id = pg_temp.fx('B')),
  'org admin does not see B in the connected list'
);
select ok(amux.can_manage_agent_access(pg_temp.fx('B')), 'org admin can still manage B''s rules');
select ok(not amux.can_manage_agent_access(pg_temp.fx('P')), 'org admin cannot manage a personal agent');

select pg_temp.as_user(pg_temp.fx('u_aowner'));
select ok(
  exists (select 1 from amux.list_connected_agents(pg_temp.fx('team')) l
           where l.agent_id = pg_temp.fx('B') and l.is_owner and l.permission_level = 'admin' and l.can_manage),
  'owner sees B as owner, admin, manageable'
);
select ok(amux.can_manage_agent_access(pg_temp.fx('P')), 'owner manages a personal agent');

select pg_temp.as_user(pg_temp.fx('u_prompt'));
select ok(not amux.can_manage_agent_access(pg_temp.fx('B')), 'a prompt grantee cannot manage B');
select pg_temp.as_user(pg_temp.fx('u_admin'));
select ok(amux.can_manage_agent_access(pg_temp.fx('B')), 'an admin grantee can manage B');
select pg_temp.as_user(pg_temp.fx('u_owner'));
select ok(amux.can_manage_agent_access(pg_temp.fx('B')), 'org owner can manage B');
select pg_temp.as_user(pg_temp.fx('u_A3'));
select ok(not amux.can_manage_agent_access(pg_temp.fx('B')), 'an agent cannot manage access, even with the same owner');

-- ── Gateway seating expands role-granted admins ─────────────────────────────
select pg_temp.as_user(pg_temp.fx('u_aowner'));
select ok(
  (select array_agg(member_actor_id) from amux.list_agent_admin_member_actor_ids(pg_temp.fx('B')))
    @> array[pg_temp.fx('m_aowner'), pg_temp.fx('m_admin'), pg_temp.fx('m_ops'), pg_temp.fx('m_mixed')]
  and not (
    (select array_agg(member_actor_id) from amux.list_agent_admin_member_actor_ids(pg_temp.fx('B')))
      && array[pg_temp.fx('m_prompt'), pg_temp.fx('m_sales'), pg_temp.fx('m_orgadmin')]
  ),
  'admin member ids include explicit and role-derived admins, not prompt holders or org admins'
);

-- ── get_agent_access_policy ─────────────────────────────────────────────────
select ok(
  (select p->>'mode' = 'restricted'
          and p->'owner'->>'actorId' = pg_temp.fx('m_aowner')::text
          and (select array_agg((m->>'actorId')::uuid order by m->>'actorId') from jsonb_array_elements(p->'members') m)
              = (select array_agg(x order by x::text) from unnest(array[pg_temp.fx('m_prompt'), pg_temp.fx('m_admin'), pg_temp.fx('m_disabled'), pg_temp.fx('m_mixed')]) x)
          and jsonb_array_length(p->'roles') = 3
          and (p->>'canEdit')::boolean
     from amux.get_agent_access_policy(pg_temp.fx('B')) p),
  'policy lists mode, owner, prompt/admin members (not owner or view) and roles'
);

select pg_temp.as_user(pg_temp.fx('u_plain'));
select throws_ok(
  $$ select amux.get_agent_access_policy(pg_temp.fx('B')) $$,
  '42501', null,
  'a member who cannot manage B cannot read its rules'
);

select pg_temp.as_user(pg_temp.fx('u_other'));
select throws_ok(
  $$ select amux.get_agent_access_policy(pg_temp.fx('B')) $$,
  'P0002', null,
  'an agent outside the caller''s team is not found'
);

-- ── With every team agent open to everyone, nothing changes ─────────────────
-- The listing equals the pre-migration predicate (owner OR team OR a grant
-- row) and every listed team agent is usable.
reset role;
update amux.agents set use_policy = 'everyone' where id = pg_temp.fx('B');

create or replace function pg_temp.everyone_regressions()
returns table(listing_mismatches int, visible_not_usable int)
language plpgsql as $$
declare
  r record;
  v_mismatch int := 0;
  v_unusable int := 0;
begin
  for r in
    select a.id as actor_id, a.user_id, a.team_id
      from amux.actors a
     where a.team_id in (pg_temp.fx('team'), pg_temp.fx('team2'))
       and a.actor_type = 'member'
  loop
    perform set_config('request.jwt.claims', json_build_object('sub', r.user_id::text, 'role', 'authenticated')::text, true);
    if exists (
      (select l.agent_id from amux.list_connected_agents(pg_temp.fx('team')) l
       except
       select ag.id from amux.agents ag join amux.actors a on a.id = ag.id
        where a.team_id = pg_temp.fx('team') and ag.status = 'active'
          and (ag.owner_member_id = amux.current_actor_id_for_team(pg_temp.fx('team'))
               or ag.visibility = 'team'
               or exists (select 1 from amux.agent_member_access ama
                           where ama.agent_id = ag.id
                             and ama.member_id = amux.current_actor_id_for_team(pg_temp.fx('team')))))
      union all
      (select ag.id from amux.agents ag join amux.actors a on a.id = ag.id
        where a.team_id = pg_temp.fx('team') and ag.status = 'active'
          and (ag.owner_member_id = amux.current_actor_id_for_team(pg_temp.fx('team'))
               or ag.visibility = 'team'
               or exists (select 1 from amux.agent_member_access ama
                           where ama.agent_id = ag.id
                             and ama.member_id = amux.current_actor_id_for_team(pg_temp.fx('team'))))
       except
       select l.agent_id from amux.list_connected_agents(pg_temp.fx('team')) l)
    ) then
      v_mismatch := v_mismatch + 1;
    end if;
    if r.team_id = pg_temp.fx('team') then
      select v_unusable + count(*) into v_unusable
        from amux.list_connected_agents(pg_temp.fx('team')) l
       where l.visibility = 'team'
         and exists (select 1 from amux.members m where m.id = r.actor_id and m.status <> 'disabled')
         and coalesce(amux.check_agent_permission(l.agent_id, r.actor_id), '') not in ('prompt', 'admin');
    end if;
  end loop;
  return query select v_mismatch, v_unusable;
end;
$$;

select is(
  (select listing_mismatches from pg_temp.everyone_regressions()),
  0,
  'everyone: the connected list equals the legacy visibility predicate for every member'
);
select is(
  (select visible_not_usable from pg_temp.everyone_regressions()),
  0,
  'everyone: every team agent a member sees is one they can use'
);

update amux.agents set use_policy = 'restricted' where id = pg_temp.fx('B');

-- ── Legacy per-member RPCs share the manager check ──────────────────────────
select pg_temp.as_user(pg_temp.fx('u_plain'));
select throws_ok(
  $$ select * from amux.grant_agent_member_access(pg_temp.fx('B'), pg_temp.fx('m_plain'), 'prompt') $$,
  '42501', null,
  'a non-manager cannot grant through the legacy RPC'
);

select pg_temp.as_user(pg_temp.fx('u_prompt'));
select is(
  (select count(*)::int from amux.list_agent_member_access(pg_temp.fx('B'))),
  1,
  'a non-manager lists only their own grant row'
);

select pg_temp.as_user(pg_temp.fx('u_orgadmin'));
select lives_ok(
  $$ select * from amux.grant_agent_member_access(pg_temp.fx('B'), pg_temp.fx('m_plain'), 'prompt') $$,
  'org admin grants through the legacy RPC'
);
select is(pg_temp.perm('B', 'm_plain'), 'prompt', 'the legacy grant takes effect immediately');

select lives_ok(
  $$ select amux.revoke_agent_member_access(pg_temp.fx('B'), pg_temp.fx('m_aowner')) $$,
  'revoking the owner through the legacy RPC is accepted'
);
select is(pg_temp.perm('B', 'm_aowner'), 'admin', 'the owner keeps admin after a revoke attempt');
reset role;
select ok(
  exists (select 1 from amux.agent_member_access
           where agent_id = pg_temp.fx('B') and member_id = pg_temp.fx('m_aowner') and permission_level = 'admin'),
  'the owner''s admin row is never deleted'
);
select pg_temp.as_user(pg_temp.fx('u_orgadmin'));

select lives_ok(
  $$ select amux.revoke_agent_member_access(pg_temp.fx('B'), pg_temp.fx('m_plain')) $$,
  'org admin revokes through the legacy RPC'
);
select is(pg_temp.perm('B', 'm_plain'), null, 'the revoke takes effect immediately');

-- ── set_agent_access_policy ─────────────────────────────────────────────────
select pg_temp.as_user(pg_temp.fx('u_prompt'));
select throws_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('B'), 'everyone', '[]', '[]') $$,
  '42501', null,
  'a prompt grantee cannot change the rules'
);

select pg_temp.as_user(pg_temp.fx('u_other'));
select throws_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('B'), 'everyone', '[]', '[]') $$,
  'P0002', null,
  'an agent outside the caller''s team is not found'
);

select pg_temp.as_user(pg_temp.fx('u_orgadmin'));
select is(
  amux.set_agent_access_policy(
    pg_temp.fx('E'), 'restricted',
    jsonb_build_array(jsonb_build_object('actorId', pg_temp.fx('m_plain'), 'level', 'prompt')),
    jsonb_build_array(jsonb_build_object('roleId', pg_temp.fx('sales'), 'level', 'prompt'))
  )->>'mode',
  'restricted',
  'org admin restricts E and gets the saved policy back'
);
select is(pg_temp.perm('E', 'm_plain'), 'prompt', 'the listed member can use E');
select is(pg_temp.perm('E', 'm_sales'), 'prompt', 'the listed role can use E');
select is(pg_temp.perm('E', 'm_orgadmin'), null, 'org admin who wrote the rules gets no use from it');
select is(pg_temp.perm('E', 'm_admin'), null, 'grants missing from the request are removed');
reset role;
select ok(
  exists (select 1 from amux.agent_member_access
           where agent_id = pg_temp.fx('E') and member_id = pg_temp.fx('m_aowner') and permission_level = 'admin'),
  'the owner''s admin row is written back'
);

select pg_temp.as_user(pg_temp.fx('u_ops'));
select lives_ok(
  $$ select amux.set_agent_access_policy(
       pg_temp.fx('B'), 'restricted',
       jsonb_build_array(
         jsonb_build_object('actorId', pg_temp.fx('m_prompt'), 'level', 'prompt'),
         jsonb_build_object('actorId', pg_temp.fx('m_prompt'), 'level', 'admin'),
         jsonb_build_object('actorId', pg_temp.fx('m_aowner'), 'level', 'prompt')),
       jsonb_build_array(jsonb_build_object('roleId', pg_temp.fx('ops'), 'level', 'admin'))) $$,
  'a role-granted admin rewrites B'
);
select ok(
  pg_temp.perm('B', 'm_prompt') = 'admin'
  and pg_temp.perm('B', 'm_aowner') = 'admin'
  and pg_temp.perm('B', 'm_sales') is null
  and not exists (select 1 from amux.agent_member_access
                   where agent_id = pg_temp.fx('B') and member_id = pg_temp.fx('m_view')),
  'duplicates keep the higher level, the owner stays admin, dropped grants and view rows are gone'
);

select pg_temp.as_user(pg_temp.fx('u_aowner'));
select throws_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('B'), 'some', '[]', '[]') $$,
  '22023', null, 'an unknown mode is rejected'
);
select throws_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('B'), 'restricted',
       jsonb_build_array(jsonb_build_object('actorId', pg_temp.fx('m_plain'), 'level', 'view')), '[]') $$,
  '22023', null, 'view is not a level the panel can grant'
);
select throws_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('B'), 'restricted',
       jsonb_build_array(jsonb_build_object('actorId', 'not-a-uuid', 'level', 'prompt')), '[]') $$,
  '22023', null, 'a malformed member id is rejected'
);
select throws_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('B'), 'restricted',
       jsonb_build_array(jsonb_build_object('actorId', pg_temp.fx('m_other'), 'level', 'prompt')), '[]') $$,
  '22023', null, 'a member of another team is rejected'
);
select throws_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('B'), 'restricted',
       jsonb_build_array(jsonb_build_object('actorId', pg_temp.fx('A1'), 'level', 'prompt')), '[]') $$,
  '22023', null, 'an agent is not a member'
);
select throws_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('B'), 'restricted', '[]',
       jsonb_build_array(jsonb_build_object('roleId', pg_temp.fx('foreign'), 'level', 'prompt'))) $$,
  '22023', null, 'a role of another org is rejected'
);
select throws_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('B'), 'restricted', '[]',
       jsonb_build_array(jsonb_build_object('roleId', pg_temp.fx('dormant'), 'level', 'prompt'))) $$,
  '22023', null, 'an inactive role is rejected'
);
select throws_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('B'), 'restricted', '[]',
       jsonb_build_array(jsonb_build_object('roleId', pg_temp.fx('owner_role'), 'level', 'prompt'))) $$,
  '22023', null, 'the owner role is rejected'
);
select throws_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('B'), 'restricted', '[]',
       jsonb_build_array(jsonb_build_object('roleId', pg_temp.fx('member_role'), 'level', 'prompt'))) $$,
  '22023', null, 'the member role is rejected'
);
select throws_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('P'), 'restricted', '[]', '[]') $$,
  '55000', null, 'a personal agent cannot be restricted'
);

-- ── Revoking a role takes effect at once ────────────────────────────────────
select lives_ok(
  $$ select amux.set_agent_access_policy(pg_temp.fx('B'), 'restricted',
       jsonb_build_array(jsonb_build_object('actorId', pg_temp.fx('m_prompt'), 'level', 'prompt')),
       jsonb_build_array(jsonb_build_object('roleId', pg_temp.fx('sales'), 'level', 'prompt'))) $$,
  'owner grants the sales role on B'
);
select is(pg_temp.perm('B', 'm_sales'), 'prompt', 'a sales member can use B right away');

reset role;
update amux.org_roles_users set status = 'inactive'
 where user_id = pg_temp.fx('u_sales') and role_id = pg_temp.fx('sales');
select is(pg_temp.perm('B', 'm_sales'), null, 'losing the role removes use right away');
update amux.org_roles_users set status = 'active'
 where user_id = pg_temp.fx('u_sales') and role_id = pg_temp.fx('sales');

-- ── use_policy is only written through set_agent_access_policy ─────────────
select pg_temp.as_user(pg_temp.fx('u_A3'));
select throws_ok(
  $$ update amux.agents set use_policy = 'restricted' where id = pg_temp.fx('A3') $$,
  '42501', null, 'an agent cannot change its own use_policy through its row'
);
select lives_ok(
  $$ update amux.agents set use_policy = use_policy, updated_at = now() where id = pg_temp.fx('A3') $$,
  'an agent still writes its own row when use_policy is unchanged'
);
reset role;
select is(
  (select use_policy from amux.agents where id = pg_temp.fx('A3')),
  'everyone',
  'the refused write left use_policy alone'
);

-- ── Tightening the rules removes nobody (§5.1, acceptance 6) ────────────────
-- m_plain shares a session with B, whose rules leave them out: they keep
-- reading it and B keeps its seat; only a new mention of B is refused.
reset role;
insert into fx values ('S', gen_random_uuid());
insert into amux.sessions (id, team_id, created_by_actor_id, primary_agent_id, mode, title)
values (pg_temp.fx('S'), pg_temp.fx('team'), pg_temp.fx('m_plain'), pg_temp.fx('B'), 'collab', 'Before the rules');
insert into amux.session_participants (session_id, actor_id, role) values
  (pg_temp.fx('S'), pg_temp.fx('m_plain'), 'owner'),
  (pg_temp.fx('S'), pg_temp.fx('B'), 'agent');
insert into amux.messages (team_id, session_id, sender_actor_id, kind, content) values
  (pg_temp.fx('team'), pg_temp.fx('S'), pg_temp.fx('m_plain'), 'text', '@B 帮我看看'),
  (pg_temp.fx('team'), pg_temp.fx('S'), pg_temp.fx('B'), 'text', '好的');

select pg_temp.as_user(pg_temp.fx('u_plain'));
select is(
  (select count(*)::int from amux.messages where session_id = pg_temp.fx('S')),
  2,
  'a member the rules leave out still reads the session history'
);
select ok(
  exists (select 1 from amux.session_participants
           where session_id = pg_temp.fx('S') and actor_id = pg_temp.fx('B')),
  'the agent keeps its seat in that session'
);
select is(
  amux.agents_not_permitted(pg_temp.fx('m_plain'), array[pg_temp.fx('B')]),
  array[pg_temp.fx('B')],
  'a new mention of the agent in that session is refused'
);
reset role;

-- ── Rules survive team -> personal -> team ──────────────────────────────────
select pg_temp.as_user(pg_temp.fx('u_aowner'));
select lives_ok(
  $$ select amux.make_agent_personal(pg_temp.fx('B')) $$,
  'owner makes B personal'
);
select ok(
  pg_temp.perm('B', 'm_sales') is null and pg_temp.perm('B', 'm_prompt') is null,
  'while personal, nobody but the owner can use B'
);
reset role;
select is(
  (select count(*)::int from amux.agent_role_access where agent_id = pg_temp.fx('B')),
  1,
  'going personal keeps the role rules'
);

select pg_temp.as_user(pg_temp.fx('u_aowner'));
select lives_ok(
  $$ select amux.share_agent_to_team(pg_temp.fx('B')) $$,
  'owner shares B with the team again'
);
select ok(
  (select use_policy from amux.agents where id = pg_temp.fx('B')) = 'restricted'
  and pg_temp.perm('B', 'm_sales') = 'prompt'
  and pg_temp.perm('B', 'm_prompt') = 'prompt'
  and pg_temp.perm('B', 'm_plain') is null,
  'sharing again restores the restricted mode and its rules'
);

-- ── Wrapper owners must execute the locked-down helpers ─────────────────────
-- CREATE OR REPLACE keeps a historical owner. Hangzhou Dev still owns
-- check_agent_permission / can_prompt_agent as an older migration role, while
-- the helpers created later are executable only by their owner and
-- service_role. Nested SECURITY DEFINER calls then fail with permission
-- denied, and daemons drop the turn.
reset role;
select ok(
  (select has_function_privilege(pg_get_userbyid(p.proowner),
                                 'amux.may_read_agent_permission(uuid, uuid)',
                                 'execute')
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'amux' and p.proname = 'check_agent_permission'),
  'check_agent_permission owner can execute may_read_agent_permission'
);
select ok(
  (select has_function_privilege(pg_get_userbyid(p.proowner),
                                 'amux.effective_agent_permission(uuid, uuid)',
                                 'execute')
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'amux' and p.proname = 'check_agent_permission'),
  'check_agent_permission owner can execute effective_agent_permission'
);
select ok(
  (select has_function_privilege(pg_get_userbyid(p.proowner),
                                 'amux.effective_agent_permission(uuid, uuid)',
                                 'execute')
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'amux' and p.proname = 'can_prompt_agent'),
  'can_prompt_agent owner can execute effective_agent_permission'
);
select ok(
  not has_function_privilege('authenticated', 'amux.may_read_agent_permission(uuid, uuid)', 'execute'),
  'authenticated still cannot call may_read_agent_permission'
);

-- Owner-split regression. CREATE ROLE is not transactional, so the role is
-- dropped at the end even though the rest of the file rolls back.
create temporary table pg_temp.wrapper_owners (
  proname text primary key,
  owner name not null
) on commit drop;
insert into pg_temp.wrapper_owners
select p.proname, pg_get_userbyid(p.proowner)
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'amux'
   and p.proname in ('check_agent_permission', 'can_prompt_agent');

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'agent_perm_legacy_owner') then
    drop role agent_perm_legacy_owner;
  end if;
  create role agent_perm_legacy_owner nologin;
end $$;
grant usage, create on schema amux to agent_perm_legacy_owner;
revoke execute on function amux.may_read_agent_permission(uuid, uuid) from agent_perm_legacy_owner;
revoke execute on function amux.effective_agent_permission(uuid, uuid) from agent_perm_legacy_owner;
alter function amux.check_agent_permission(uuid, uuid) owner to agent_perm_legacy_owner;
alter function amux.can_prompt_agent(uuid) owner to agent_perm_legacy_owner;
select ok(
  not has_function_privilege('agent_perm_legacy_owner',
                             'amux.may_read_agent_permission(uuid, uuid)',
                             'execute'),
  'a historical wrapper owner cannot execute may_read_agent_permission before repair'
);
select ok(
  not has_function_privilege('agent_perm_legacy_owner',
                             'amux.effective_agent_permission(uuid, uuid)',
                             'execute'),
  'a historical wrapper owner cannot execute effective_agent_permission before repair'
);

do $$
declare
  wrapper_owner name;
begin
  for wrapper_owner in
    select distinct pg_get_userbyid(p.proowner)
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'amux'
       and p.proname in ('check_agent_permission', 'can_prompt_agent')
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
select ok(
  has_function_privilege('agent_perm_legacy_owner',
                         'amux.may_read_agent_permission(uuid, uuid)',
                         'execute')
  and has_function_privilege('agent_perm_legacy_owner',
                             'amux.effective_agent_permission(uuid, uuid)',
                             'execute'),
  'granting execute to the wrapper owner repairs the split'
);
select pg_temp.as_user(pg_temp.fx('u_plain'));
select is(
  amux.check_agent_permission(pg_temp.fx('E'), pg_temp.fx('m_plain')),
  'prompt',
  'after the grant, a member can still read their own level'
);
reset role;
do $$
declare
  v_check name;
  v_prompt name;
begin
  select owner into v_check from pg_temp.wrapper_owners where proname = 'check_agent_permission';
  select owner into v_prompt from pg_temp.wrapper_owners where proname = 'can_prompt_agent';
  execute format('alter function amux.check_agent_permission(uuid, uuid) owner to %I', v_check);
  execute format('alter function amux.can_prompt_agent(uuid) owner to %I', v_prompt);
end $$;
drop owned by agent_perm_legacy_owner;
drop role agent_perm_legacy_owner;

select * from finish();
rollback;
