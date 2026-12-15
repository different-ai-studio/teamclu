-- owned_agent_avatar.test.sql
--
-- amux.update_owned_agent_avatar (20261215100000_owned_agent_avatar.sql):
-- the agent's owner sets or clears its avatar; anyone else is refused.

begin;

select plan(11);

create or replace function pg_temp.as_user(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_user::text, 'role', 'authenticated')::text,
    true);
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;

-- ── Shape ────────────────────────────────────────────────────────────────────

select has_function('amux', 'update_owned_agent_avatar', array['uuid', 'text'],
                    'update_owned_agent_avatar(uuid, text) exists');
select ok(
  has_function_privilege('authenticated', 'amux.update_owned_agent_avatar(uuid, text)', 'EXECUTE')
  and not has_function_privilege('anon', 'amux.update_owned_agent_avatar(uuid, text)', 'EXECUTE'),
  'authenticated may call it, anon may not'
);

-- ── Fixture ──────────────────────────────────────────────────────────────────
-- Owner owns the agent; Member is on the same team; Outsider is on another.

insert into auth.users (id, email, aud, role, instance_id) values
  ('9a7a0000-0000-4000-8000-000000000001', 'oaa-owner@amux.test',    'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('9a7a0000-0000-4000-8000-000000000002', 'oaa-member@amux.test',   'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('9a7a0000-0000-4000-8000-000000000003', 'oaa-outsider@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000')
on conflict do nothing;

insert into amux.teams (id, slug, name) values
  ('0a7a0000-0000-4000-8000-000000000001', 'oaa-team',  'OAA Team'),
  ('0a7a0000-0000-4000-8000-000000000002', 'oaa-other', 'OAA Other');

insert into amux.actors (id, team_id, actor_type, display_name, user_id, avatar_url) values
  ('1a7a0000-0000-4000-8000-000000000001', '0a7a0000-0000-4000-8000-000000000001', 'member', 'OAA Owner',    '9a7a0000-0000-4000-8000-000000000001', null),
  ('1a7a0000-0000-4000-8000-000000000002', '0a7a0000-0000-4000-8000-000000000001', 'member', 'OAA Member',   '9a7a0000-0000-4000-8000-000000000002', null),
  ('1a7a0000-0000-4000-8000-000000000003', '0a7a0000-0000-4000-8000-000000000002', 'member', 'OAA Outsider', '9a7a0000-0000-4000-8000-000000000003', null),
  ('1a7a0000-0000-4000-8000-000000000011', '0a7a0000-0000-4000-8000-000000000001', 'agent',  'OAA Agent',    null, 'https://example.com/old.png');

insert into amux.members (id, status) values
  ('1a7a0000-0000-4000-8000-000000000001', 'active'),
  ('1a7a0000-0000-4000-8000-000000000002', 'active'),
  ('1a7a0000-0000-4000-8000-000000000003', 'active');

insert into amux.team_members (team_id, member_id, role) values
  ('0a7a0000-0000-4000-8000-000000000001', '1a7a0000-0000-4000-8000-000000000001', 'owner'),
  ('0a7a0000-0000-4000-8000-000000000001', '1a7a0000-0000-4000-8000-000000000002', 'member'),
  ('0a7a0000-0000-4000-8000-000000000002', '1a7a0000-0000-4000-8000-000000000003', 'owner');

insert into amux.agents (id, owner_member_id, status, visibility) values
  ('1a7a0000-0000-4000-8000-000000000011', '1a7a0000-0000-4000-8000-000000000001', 'active', 'team');

-- ── Not the owner ────────────────────────────────────────────────────────────

select pg_temp.as_user('9a7a0000-0000-4000-8000-000000000002');
select throws_ok(
  $$ select * from amux.update_owned_agent_avatar('1a7a0000-0000-4000-8000-000000000011', 'https://example.com/m.png') $$,
  '42501', 'only agent owner can update agent avatar',
  'a teammate who does not own the agent is refused'
);

select pg_temp.as_user('9a7a0000-0000-4000-8000-000000000003');
select throws_ok(
  $$ select * from amux.update_owned_agent_avatar('1a7a0000-0000-4000-8000-000000000011', 'https://example.com/x.png') $$,
  '42501', 'only agent owner can update agent avatar',
  'a member of another team is refused'
);

select pg_temp.as_user('9a7a0000-0000-4000-8000-000000000001');
select throws_ok(
  $$ select * from amux.update_owned_agent_avatar('1a7a0000-0000-4000-8000-000000000001', 'https://example.com/x.png') $$,
  '42501', 'only agent owner can update agent avatar',
  'a member actor id is not an agent and is refused'
);

-- ── Owner ────────────────────────────────────────────────────────────────────

select throws_ok(
  $$ select * from amux.update_owned_agent_avatar('1a7a0000-0000-4000-8000-000000000011', 'javascript:alert(1)') $$,
  '23514', 'avatar url must be http(s)',
  'a non-http url is rejected'
);

select is(
  (select avatar_url from amux.update_owned_agent_avatar(
     '1a7a0000-0000-4000-8000-000000000011', '  https://example.com/new.png  ')),
  'https://example.com/new.png',
  'the owner sets the avatar and gets the trimmed url back'
);

select is(
  (select avatar_url from amux.update_owned_agent_avatar('1a7a0000-0000-4000-8000-000000000011', '')),
  null,
  'an empty url clears the avatar'
);

reset role;

select is(
  (select avatar_url from amux.actors where id = '1a7a0000-0000-4000-8000-000000000011'),
  null,
  'the cleared avatar is stored'
);

select is(
  (select display_name from amux.actors where id = '1a7a0000-0000-4000-8000-000000000011'),
  'OAA Agent',
  'the display name is untouched'
);

select is(
  (select avatar_url from amux.actors where id = '1a7a0000-0000-4000-8000-000000000002'),
  null,
  'no other actor row changed'
);

select * from finish();
rollback;
