-- team_memories.test.sql
--
-- Verifies schema, constraints, and RLS isolation for amux.team_memories
-- and amux.team_memory_candidates (#2801 / #2830).
--
-- Run via:
--   ./run.sh team_memories.test.sql

begin;

select plan(9);

create or replace function pg_temp.as_user(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
                     json_build_object('sub', p_user::text, 'role', 'authenticated')::text,
                     true);
  perform set_config('role', 'authenticated', true);
end;
$$;

create or replace function pg_temp.as_service_role()
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
                     json_build_object('role', 'service_role')::text,
                     true);
  perform set_config('role', 'service_role', true);
end;
$$;

-- Fixtures: Alice (human owner), Bob (human member), Bot (agent), Carol (outsider)
insert into auth.users (id, email, aud, role, instance_id) values
  ('10000000-0000-0000-0000-000000000001', 'alice-mem@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('10000000-0000-0000-0000-000000000002', 'bob-mem@amux.test',   'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('10000000-0000-0000-0000-000000000003', 'bot-mem@amux.test',   'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('10000000-0000-0000-0000-000000000004', 'carol-mem@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000')
on conflict do nothing;

select pg_temp.as_user('10000000-0000-0000-0000-000000000001');
select * from amux.create_team('Memory Test Team', p_oid => null);

select pg_temp.as_service_role();
do $$
declare
  v_team_id uuid;
begin
  select id into v_team_id from amux.teams where slug = 'memory-test-team';
  insert into amux.team_members (team_id, user_id, role) values
    (v_team_id, '10000000-0000-0000-0000-000000000002', 'member'),
    (v_team_id, '10000000-0000-0000-0000-000000000003', 'member');
  insert into amux.actors (team_id, user_id, actor_type, display_name) values
    (v_team_id, '10000000-0000-0000-0000-000000000002', 'member', 'Bob'),
    (v_team_id, '10000000-0000-0000-0000-000000000003', 'agent',  'Team Bot');
end
$$;

-- 1-2. Tables exist
select has_table('amux', 'team_memories', 'amux.team_memories exists');
select has_table('amux', 'team_memory_candidates', 'amux.team_memory_candidates exists');

-- 3. Human Alice can insert team memory & personal memory
select pg_temp.as_user('10000000-0000-0000-0000-000000000001');
select lives_ok(
  $q$
    insert into amux.team_memories (team_id, scope, scope_target_id, category, content, proposed_by_actor_id, confirmed_by_actor_id)
    select t.id, 'team', null, 'glossary', '日报有效客流口径不含免费体验券核销。', a.id, a.id
      from amux.teams t
      join amux.actors a on a.team_id = t.id and a.user_id = '10000000-0000-0000-0000-000000000001'
     where t.slug = 'memory-test-team';
  $q$,
  'human member can insert active team memory'
);

select lives_ok(
  $q$
    insert into amux.team_memories (team_id, scope, scope_target_id, category, content, proposed_by_actor_id, confirmed_by_actor_id)
    select t.id, 'personal', a.id, 'preference', '我个人周报习惯先写结论再附数据表。', a.id, a.id
      from amux.teams t
      join amux.actors a on a.team_id = t.id and a.user_id = '10000000-0000-0000-0000-000000000001'
     where t.slug = 'memory-test-team';
  $q$,
  'human member can insert own personal memory'
);

-- 4. Agent cannot insert directly into amux.team_memories with scope=team
select pg_temp.as_user('10000000-0000-0000-0000-000000000003');
select throws_ok(
  $q$
    insert into amux.team_memories (team_id, scope, scope_target_id, category, content, proposed_by_actor_id)
    select t.id, 'team', null, 'rule', 'Agent 不应直接写入正式团队记忆。', a.id
      from amux.teams t
      join amux.actors a on a.team_id = t.id and a.user_id = '10000000-0000-0000-0000-000000000003'
     where t.slug = 'memory-test-team';
  $q$,
  '42501',
  null,
  'agent cannot directly insert active team memory'
);

-- 5. Agent CAN propose a candidate
select lives_ok(
  $q$
    insert into amux.team_memory_candidates (team_id, trigger_source, scope, category, content, proposed_by_actor_id)
    select t.id, 'correction_agent', 'team', 'rule', '发版前必须在测试群同步通知。', a.id
      from amux.teams t
      join amux.actors a on a.team_id = t.id and a.user_id = '10000000-0000-0000-0000-000000000003'
     where t.slug = 'memory-test-team';
  $q$,
  'agent can propose a team memory candidate'
);

-- 6. Bob sees team memory (1) and NOT Alice personal memory
select pg_temp.as_user('10000000-0000-0000-0000-000000000002');
select is(
  (select count(*)::int from amux.team_memories),
  1,
  'Bob sees team memory but not Alice personal memory'
);

-- 7. Alice sees both team and her personal memory (2)
select pg_temp.as_user('10000000-0000-0000-0000-000000000001');
select is(
  (select count(*)::int from amux.team_memories),
  2,
  'Alice sees team memory plus her own personal memory'
);

-- 8. Outsider Carol sees nothing (0)
select pg_temp.as_user('10000000-0000-0000-0000-000000000004');
select is(
  (select count(*)::int from amux.team_memories),
  0,
  'outsider sees zero team memories'
);

select * from finish();
rollback;
