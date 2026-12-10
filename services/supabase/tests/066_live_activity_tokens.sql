-- amux.live_activity_tokens and its two client functions (20261202000100;
-- the upsert gained p_agent_actor_id in 20261207100000).

begin;

select plan(17);

select has_table('amux', 'live_activity_tokens', 'live_activity_tokens exists');
select col_is_pk('amux', 'live_activity_tokens', array['session_id', 'user_id', 'device_id'],
                 'one token per (session, user, device)');
select ok(
  (select relrowsecurity from pg_catalog.pg_class
    where oid = 'amux.live_activity_tokens'::regclass),
  'RLS is enabled on live_activity_tokens'
);
select ok(
  not has_table_privilege('authenticated', 'amux.live_activity_tokens', 'SELECT')
  and not has_table_privilege('anon', 'amux.live_activity_tokens', 'SELECT'),
  'clients cannot read the table directly'
);
select ok(
  has_function_privilege('authenticated', 'amux.upsert_current_user_live_activity_token(uuid, text, text, uuid)', 'EXECUTE')
  and has_function_privilege('authenticated', 'amux.delete_current_user_live_activity_token(uuid, text, text)', 'EXECUTE')
  and not has_function_privilege('anon', 'amux.upsert_current_user_live_activity_token(uuid, text, text, uuid)', 'EXECUTE'),
  'authenticated may call the token functions, anon may not'
);

insert into public.orgs (id, name)
values ('06600000-0000-0000-0000-000000000099', 'Live activity org');

insert into auth.users (id, email) values
  ('96600000-0000-0000-0000-000000000011', 'la-member@example.com'),
  ('96600000-0000-0000-0000-000000000012', 'la-teammate@example.com'),
  ('96600000-0000-0000-0000-000000000013', 'la-outsider@example.com');

insert into amux.teams (id, slug, name, oid) values
  ('06600000-0000-0000-0000-000000000011', 'live-activity', 'Live Activity',
   '06600000-0000-0000-0000-000000000099');

insert into amux.actors (id, team_id, actor_type, display_name, user_id) values
  ('16600000-0000-0000-0000-000000000011', '06600000-0000-0000-0000-000000000011', 'member', 'Member',   '96600000-0000-0000-0000-000000000011'),
  ('16600000-0000-0000-0000-000000000012', '06600000-0000-0000-0000-000000000011', 'member', 'Teammate', '96600000-0000-0000-0000-000000000012');

insert into amux.members (id, status) values
  ('16600000-0000-0000-0000-000000000011', 'active'),
  ('16600000-0000-0000-0000-000000000012', 'active');

insert into amux.team_members (id, team_id, member_id, role) values
  ('26600000-0000-0000-0000-000000000011', '06600000-0000-0000-0000-000000000011', '16600000-0000-0000-0000-000000000011', 'member'),
  ('26600000-0000-0000-0000-000000000012', '06600000-0000-0000-0000-000000000011', '16600000-0000-0000-0000-000000000012', 'member');

insert into amux.sessions (id, team_id, created_by_actor_id, mode, title) values
  ('56600000-0000-0000-0000-000000000001', '06600000-0000-0000-0000-000000000011', '16600000-0000-0000-0000-000000000011', 'collab', 'mine'),
  ('56600000-0000-0000-0000-000000000002', '06600000-0000-0000-0000-000000000011', '16600000-0000-0000-0000-000000000012', 'collab', 'teammate only');

insert into amux.session_participants (session_id, actor_id) values
  ('56600000-0000-0000-0000-000000000001', '16600000-0000-0000-0000-000000000011'),
  ('56600000-0000-0000-0000-000000000002', '16600000-0000-0000-0000-000000000012');

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '96600000-0000-0000-0000-000000000011';

select lives_ok(
  $$select amux.upsert_current_user_live_activity_token(
      '56600000-0000-0000-0000-000000000001', 'iphone', 'ABCDEF0123456789abcdef')$$,
  'a participant can register a token'
);
select lives_ok(
  $$select amux.upsert_current_user_live_activity_token(
      '56600000-0000-0000-0000-000000000001', 'iphone', '0011223344556677')$$,
  'registering again for the same device replaces the token'
);
select lives_ok(
  $$select amux.upsert_current_user_live_activity_token(
      '56600000-0000-0000-0000-000000000001', 'ipad', 'ffffffffffffffff')$$,
  'a second device gets its own row'
);
select throws_ok(
  $$select amux.upsert_current_user_live_activity_token(
      '56600000-0000-0000-0000-000000000002', 'iphone', '0011223344556677')$$,
  'P0002',
  'session not found',
  'cannot register for a session you are not in'
);
select throws_ok(
  $$select amux.upsert_current_user_live_activity_token(
      '56600000-0000-0000-0000-000000000001', 'iphone', 'not-hex!')$$,
  '22023',
  'token must be a hex APNs token',
  'rejects a non-hex token'
);
select throws_ok(
  $$select amux.upsert_current_user_live_activity_token(
      '56600000-0000-0000-0000-000000000001', '', '0011223344556677')$$,
  '22023',
  'deviceId is required',
  'rejects an empty device id'
);

-- A teammate's delete never reaches my row.
set local request.jwt.claim.sub = '96600000-0000-0000-0000-000000000012';
select lives_ok(
  $$select amux.delete_current_user_live_activity_token('56600000-0000-0000-0000-000000000001', 'iphone')$$,
  'deleting a row you do not own is a silent no-op'
);

set local request.jwt.claim.sub = '96600000-0000-0000-0000-000000000011';
-- A late DELETE for a token the device has since replaced leaves the new one.
select lives_ok(
  $$select amux.delete_current_user_live_activity_token(
      '56600000-0000-0000-0000-000000000001', 'iphone', 'ABCDEF0123456789abcdef')$$,
  'a delete naming a retired token is a no-op'
);
select lives_ok(
  $$select amux.delete_current_user_live_activity_token('56600000-0000-0000-0000-000000000001', 'ipad', 'FFFFFFFFFFFFFFFF')$$,
  'the owner can delete their token (token compared case-insensitively)'
);

reset role;

select is(
  (select token from amux.live_activity_tokens
    where session_id = '56600000-0000-0000-0000-000000000001'
      and user_id = '96600000-0000-0000-0000-000000000011'
      and device_id = 'iphone'),
  '0011223344556677',
  'the iPhone row holds the latest token and survived the teammate''s delete'
);
select is(
  (select count(*)::int from amux.live_activity_tokens
    where session_id = '56600000-0000-0000-0000-000000000001'),
  1,
  'the iPad row is gone'
);

-- Tokens go with their session.
delete from amux.sessions where id = '56600000-0000-0000-0000-000000000001';
select is(
  (select count(*)::int from amux.live_activity_tokens),
  0,
  'deleting the session cascades to its tokens'
);

select * from finish();
rollback;
