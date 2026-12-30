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

-- Fixtures (seeded as session role before switching to authenticated):
--   Alice = human owner, Bob = human member, Bot = team agent, Carol = outsider
insert into auth.users (id, email, aud, role, instance_id) values
  ('f1010001-0000-4000-8000-000000000001', 'alice-mem@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('f1010001-0000-4000-8000-000000000002', 'bob-mem@amux.test',   'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('f1010001-0000-4000-8000-000000000003', 'bot-mem@amux.test',   'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('f1010001-0000-4000-8000-000000000004', 'carol-mem@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000')
on conflict do nothing;

insert into amux.teams (id, slug, name) values
  ('f1020001-0000-4000-8000-000000000000', 'memory-test-team', 'Memory Test Team');

insert into amux.actors (id, team_id, actor_type, display_name, user_id) values
  ('f1030001-0000-4000-8000-000000000001', 'f1020001-0000-4000-8000-000000000000', 'member', 'Alice',    'f1010001-0000-4000-8000-000000000001'),
  ('f1030001-0000-4000-8000-000000000002', 'f1020001-0000-4000-8000-000000000000', 'member', 'Bob',      'f1010001-0000-4000-8000-000000000002'),
  ('f1030001-0000-4000-8000-000000000003', 'f1020001-0000-4000-8000-000000000000', 'agent',  'Team Bot', 'f1010001-0000-4000-8000-000000000003');

insert into amux.members (id, status) values
  ('f1030001-0000-4000-8000-000000000001', 'active'),
  ('f1030001-0000-4000-8000-000000000002', 'active');

insert into amux.team_members (team_id, member_id, role) values
  ('f1020001-0000-4000-8000-000000000000', 'f1030001-0000-4000-8000-000000000001', 'owner'),
  ('f1020001-0000-4000-8000-000000000000', 'f1030001-0000-4000-8000-000000000002', 'member');

insert into amux.agents (id, owner_member_id, status, visibility) values
  ('f1030001-0000-4000-8000-000000000003', 'f1030001-0000-4000-8000-000000000001', 'active', 'team');

-- 1-2. Tables exist
select has_table('amux', 'team_memories', 'amux.team_memories exists');
select has_table('amux', 'team_memory_candidates', 'amux.team_memory_candidates exists');

-- 3-4. Human Alice can insert team memory & personal memory
select pg_temp.as_user('f1010001-0000-4000-8000-000000000001');
select lives_ok(
  $q$
    insert into amux.team_memories (team_id, scope, scope_target_id, category, content, proposed_by_actor_id, confirmed_by_actor_id)
    values (
      'f1020001-0000-4000-8000-000000000000',
      'team',
      null,
      'glossary',
      '日报有效客流口径不含免费体验券核销。',
      'f1030001-0000-4000-8000-000000000001',
      'f1030001-0000-4000-8000-000000000001'
    );
  $q$,
  'human member can insert active team memory'
);

select lives_ok(
  $q$
    insert into amux.team_memories (team_id, scope, scope_target_id, category, content, proposed_by_actor_id, confirmed_by_actor_id)
    values (
      'f1020001-0000-4000-8000-000000000000',
      'personal',
      'f1030001-0000-4000-8000-000000000001',
      'preference',
      '我个人周报习惯先写结论再附数据表。',
      'f1030001-0000-4000-8000-000000000001',
      'f1030001-0000-4000-8000-000000000001'
    );
  $q$,
  'human member can insert own personal memory'
);

-- 5. Agent cannot insert directly into amux.team_memories with scope=team
select pg_temp.as_user('f1010001-0000-4000-8000-000000000003');
select throws_ok(
  $q$
    insert into amux.team_memories (team_id, scope, scope_target_id, category, content, proposed_by_actor_id)
    values (
      'f1020001-0000-4000-8000-000000000000',
      'team',
      null,
      'rule',
      'Agent 不应直接写入正式团队记忆。',
      'f1030001-0000-4000-8000-000000000003'
    );
  $q$,
  '42501',
  null,
  'agent cannot directly insert active team memory'
);

-- 6. Agent CAN propose a candidate
select lives_ok(
  $q$
    insert into amux.team_memory_candidates (team_id, trigger_source, scope, category, content, proposed_by_actor_id)
    values (
      'f1020001-0000-4000-8000-000000000000',
      'correction_agent',
      'team',
      'rule',
      '发版前必须在测试群同步通知。',
      'f1030001-0000-4000-8000-000000000003'
    );
  $q$,
  'agent can propose a team memory candidate'
);

-- 7. Bob sees team memory (1) and NOT Alice personal memory
select pg_temp.as_user('f1010001-0000-4000-8000-000000000002');
select is(
  (select count(*)::int from amux.team_memories where team_id = 'f1020001-0000-4000-8000-000000000000'),
  1,
  'Bob sees team memory but not Alice personal memory'
);

-- 8. Alice sees both team and her personal memory (2)
select pg_temp.as_user('f1010001-0000-4000-8000-000000000001');
select is(
  (select count(*)::int from amux.team_memories where team_id = 'f1020001-0000-4000-8000-000000000000'),
  2,
  'Alice sees team memory plus her own personal memory'
);

-- 9. Outsider Carol sees nothing (0)
select pg_temp.as_user('f1010001-0000-4000-8000-000000000004');
select is(
  (select count(*)::int from amux.team_memories where team_id = 'f1020001-0000-4000-8000-000000000000'),
  0,
  'outsider sees zero team memories'
);

select * from finish();
rollback;
