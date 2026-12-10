-- Push hardening (20261207100000): per-token APNs topic/environment, token
-- hand-over between accounts, the recipient badge in list_session_push_targets,
-- per-agent Live Activity rows, and is_session_participant_any_actor.

begin;

select plan(28);

-- ── Shape ────────────────────────────────────────────────────────────────────
select has_column('amux', 'device_push_tokens', 'apns_topic', 'device_push_tokens.apns_topic exists');
select has_column('amux', 'device_push_tokens', 'apns_environment', 'device_push_tokens.apns_environment exists');
select has_column('amux', 'live_activity_tokens', 'agent_actor_id', 'live_activity_tokens.agent_actor_id exists');
select has_index('amux', 'device_push_tokens', 'device_push_tokens_token_active_idx', 'active tokens are indexed by value');
select ok(
  has_function_privilege('authenticated', 'amux.register_current_user_push_token(text, text, text, text, text, text, text)', 'EXECUTE')
  and not has_function_privilege('anon', 'amux.register_current_user_push_token(text, text, text, text, text, text, text)', 'EXECUTE'),
  'authenticated may register a push token, anon may not'
);
select ok(
  has_function_privilege('authenticated', 'amux.is_session_participant_any_actor(uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'amux.is_session_participant_any_actor(uuid)', 'EXECUTE'),
  'authenticated may check participation, anon may not'
);
select hasnt_function('amux', 'upsert_current_user_live_activity_token', array['uuid', 'text', 'text'],
  'the 3-argument upsert is gone (no ambiguous overload)');

-- ── Fixture ──────────────────────────────────────────────────────────────────
insert into public.orgs (id, name)
values ('06700000-0000-0000-0000-000000000099', 'Push org');

insert into auth.users (id, email) values
  ('96700000-0000-0000-0000-000000000011', 'push-a@example.com'),
  ('96700000-0000-0000-0000-000000000012', 'push-b@example.com'),
  ('96700000-0000-0000-0000-000000000013', 'push-c@example.com');

insert into amux.teams (id, slug, name, oid) values
  ('06700000-0000-0000-0000-000000000011', 'push-team', 'Push Team',
   '06700000-0000-0000-0000-000000000099');

insert into amux.actors (id, team_id, actor_type, display_name, user_id) values
  ('16700000-0000-0000-0000-000000000011', '06700000-0000-0000-0000-000000000011', 'member', 'A', '96700000-0000-0000-0000-000000000011'),
  ('16700000-0000-0000-0000-000000000012', '06700000-0000-0000-0000-000000000011', 'member', 'B', '96700000-0000-0000-0000-000000000012'),
  ('16700000-0000-0000-0000-000000000013', '06700000-0000-0000-0000-000000000011', 'member', 'C', '96700000-0000-0000-0000-000000000013');

insert into amux.members (id, status) values
  ('16700000-0000-0000-0000-000000000011', 'active'),
  ('16700000-0000-0000-0000-000000000012', 'active'),
  ('16700000-0000-0000-0000-000000000013', 'active');

insert into amux.team_members (id, team_id, member_id, role) values
  ('26700000-0000-0000-0000-000000000011', '06700000-0000-0000-0000-000000000011', '16700000-0000-0000-0000-000000000011', 'member'),
  ('26700000-0000-0000-0000-000000000012', '06700000-0000-0000-0000-000000000011', '16700000-0000-0000-0000-000000000012', 'member'),
  ('26700000-0000-0000-0000-000000000013', '06700000-0000-0000-0000-000000000011', '16700000-0000-0000-0000-000000000013', 'member');

-- Sessions of A (all with B):
--   …01 unread: B wrote after A's marker              -> counts
--   …02 newest message is A's own, nothing from B new  -> does not count
--   …03 archived, unread                               -> does not count
--   …04 cron, unread                                   -> does not count
--   …05 read: A's marker is after B's message          -> does not count
--   …06 unread, no marker at all                       -> counts
insert into amux.sessions (id, team_id, created_by_actor_id, mode, title, source) values
  ('56700000-0000-0000-0000-000000000001', '06700000-0000-0000-0000-000000000011', '16700000-0000-0000-0000-000000000012', 'collab', 'unread', 'user'),
  ('56700000-0000-0000-0000-000000000002', '06700000-0000-0000-0000-000000000011', '16700000-0000-0000-0000-000000000012', 'collab', 'own last', 'user'),
  ('56700000-0000-0000-0000-000000000003', '06700000-0000-0000-0000-000000000011', '16700000-0000-0000-0000-000000000012', 'collab', 'archived', 'user'),
  ('56700000-0000-0000-0000-000000000004', '06700000-0000-0000-0000-000000000011', '16700000-0000-0000-0000-000000000012', 'collab', 'cron', 'cron'),
  ('56700000-0000-0000-0000-000000000005', '06700000-0000-0000-0000-000000000011', '16700000-0000-0000-0000-000000000012', 'collab', 'read', 'user'),
  ('56700000-0000-0000-0000-000000000006', '06700000-0000-0000-0000-000000000011', '16700000-0000-0000-0000-000000000012', 'collab', 'no marker', 'user');

insert into amux.session_participants (session_id, actor_id)
select s.id, a.id
  from (values ('56700000-0000-0000-0000-000000000001'::uuid), ('56700000-0000-0000-0000-000000000002'),
               ('56700000-0000-0000-0000-000000000003'), ('56700000-0000-0000-0000-000000000004'),
               ('56700000-0000-0000-0000-000000000005'), ('56700000-0000-0000-0000-000000000006')) s(id)
 cross join (values ('16700000-0000-0000-0000-000000000011'::uuid), ('16700000-0000-0000-0000-000000000012')) a(id);

insert into amux.messages (team_id, session_id, sender_actor_id, kind, content, created_at) values
  ('06700000-0000-0000-0000-000000000011', '56700000-0000-0000-0000-000000000001', '16700000-0000-0000-0000-000000000012', 'text', 'hi',   '2026-12-07 10:00+00'),
  ('06700000-0000-0000-0000-000000000011', '56700000-0000-0000-0000-000000000002', '16700000-0000-0000-0000-000000000012', 'text', 'old',  '2026-12-07 08:00+00'),
  ('06700000-0000-0000-0000-000000000011', '56700000-0000-0000-0000-000000000002', '16700000-0000-0000-0000-000000000011', 'text', 'mine', '2026-12-07 10:00+00'),
  ('06700000-0000-0000-0000-000000000011', '56700000-0000-0000-0000-000000000003', '16700000-0000-0000-0000-000000000012', 'text', 'hi',   '2026-12-07 10:00+00'),
  ('06700000-0000-0000-0000-000000000011', '56700000-0000-0000-0000-000000000004', '16700000-0000-0000-0000-000000000012', 'text', 'hi',   '2026-12-07 10:00+00'),
  ('06700000-0000-0000-0000-000000000011', '56700000-0000-0000-0000-000000000005', '16700000-0000-0000-0000-000000000012', 'text', 'hi',   '2026-12-07 10:00+00'),
  ('06700000-0000-0000-0000-000000000011', '56700000-0000-0000-0000-000000000006', '16700000-0000-0000-0000-000000000012', 'text', 'hi',   '2026-12-07 10:00+00');

-- Pin last_message_at regardless of what the insert trigger wrote.
update amux.sessions set last_message_at = '2026-12-07 10:00+00'
 where team_id = '06700000-0000-0000-0000-000000000011';
update amux.sessions set archived_at = now() where id = '56700000-0000-0000-0000-000000000003';

insert into amux.session_read_markers (team_id, session_id, actor_id, last_read_at)
select '06700000-0000-0000-0000-000000000011', v.* from (values
  ('56700000-0000-0000-0000-000000000001', '16700000-0000-0000-0000-000000000011', '2026-12-07 09:00+00'),
  ('56700000-0000-0000-0000-000000000002', '16700000-0000-0000-0000-000000000011', '2026-12-07 09:00+00'),
  ('56700000-0000-0000-0000-000000000003', '16700000-0000-0000-0000-000000000011', '2026-12-07 09:00+00'),
  ('56700000-0000-0000-0000-000000000004', '16700000-0000-0000-0000-000000000011', '2026-12-07 09:00+00'),
  ('56700000-0000-0000-0000-000000000005'::uuid, '16700000-0000-0000-0000-000000000011'::uuid, '2026-12-07 11:00+00'::timestamptz)
) v(session_id, actor_id, last_read_at);

-- ── register_current_user_push_token ─────────────────────────────────────────
set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '96700000-0000-0000-0000-000000000011';

select lives_ok(
  $$select amux.register_current_user_push_token(
      p_device_id => 'phone', p_token => 'tok-shared', p_app_version => '1.0',
      p_apns_topic => 'com.teamclu.mobile', p_apns_environment => 'sandbox')$$,
  'A registers the phone''s token with topic and environment'
);
select throws_ok(
  $$select amux.register_current_user_push_token(
      p_device_id => 'phone', p_token => 'tok-shared', p_apns_environment => 'staging')$$,
  '22023', 'environment must be sandbox or production',
  'rejects an unknown environment'
);
select throws_ok(
  $$select amux.register_current_user_push_token(
      p_device_id => 'phone', p_token => 'tok-shared', p_apns_topic => 'not a topic')$$,
  '22023', 'topic must be a bundle id',
  'rejects a topic that is not a bundle id'
);

-- B signs in on the same phone: A's row holding the token is revoked.
set local request.jwt.claim.sub = '96700000-0000-0000-0000-000000000012';
select lives_ok(
  $$select amux.register_current_user_push_token(p_device_id => 'phone-b', p_token => 'tok-shared')$$,
  'B registers the same token'
);

reset role;

select ok(
  (select revoked_at is not null from amux.device_push_tokens
    where user_id = '96700000-0000-0000-0000-000000000011' and device_id = 'phone'),
  'A''s row with the same token is revoked'
);
select is(
  (select count(*)::int from amux.device_push_tokens
    where token = 'tok-shared' and revoked_at is null),
  1,
  'only B holds the token now'
);
select is(
  (select apns_topic || '/' || apns_environment from amux.device_push_tokens
    where user_id = '96700000-0000-0000-0000-000000000011' and device_id = 'phone'),
  'com.teamclu.mobile/sandbox',
  'topic and environment were stored'
);

-- A registers again (a new token): the row is live again.
set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '96700000-0000-0000-0000-000000000011';
select lives_ok(
  $$select amux.register_current_user_push_token(
      p_device_id => 'phone', p_token => 'tok-a2',
      p_apns_topic => 'com.teamclu.mobile', p_apns_environment => 'production')$$,
  'A re-registers with a fresh token'
);
reset role;

select ok(
  (select revoked_at is null and token = 'tok-a2' and apns_environment = 'production'
     from amux.device_push_tokens
    where user_id = '96700000-0000-0000-0000-000000000011' and device_id = 'phone'),
  're-registering clears revoked_at and replaces token / environment'
);
select throws_ok(
  $$insert into amux.device_push_tokens (user_id, device_id, platform, provider, token, apns_environment)
    values ('96700000-0000-0000-0000-000000000013', 'x', 'ios', 'apns', 't', 'staging')$$,
  '23514', null,
  'the table rejects an unknown environment'
);

-- ── list_session_push_targets: token route + badge ───────────────────────────
-- B sends into …01; recipient A.
select is(
  (select r -> 'tokens' -> 0 ->> 'apns_topic'
     from jsonb_array_elements(
       amux.list_session_push_targets('56700000-0000-0000-0000-000000000001',
                                      '16700000-0000-0000-0000-000000000012') -> 'recipients') r
    where r ->> 'user_id' = '96700000-0000-0000-0000-000000000011'),
  'com.teamclu.mobile',
  'tokens carry apns_topic'
);
select is(
  (select r -> 'tokens' -> 0 ->> 'apns_environment'
     from jsonb_array_elements(
       amux.list_session_push_targets('56700000-0000-0000-0000-000000000001',
                                      '16700000-0000-0000-0000-000000000012') -> 'recipients') r
    where r ->> 'user_id' = '96700000-0000-0000-0000-000000000011'),
  'production',
  'tokens carry apns_environment'
);
select is(
  (select (r ->> 'badge')::int
     from jsonb_array_elements(
       amux.list_session_push_targets('56700000-0000-0000-0000-000000000001',
                                      '16700000-0000-0000-0000-000000000012') -> 'recipients') r
    where r ->> 'user_id' = '96700000-0000-0000-0000-000000000011'),
  2,
  'badge counts unread sessions: not own-last, archived, cron or read ones'
);

insert into amux.session_mutes (user_id, session_id)
values ('96700000-0000-0000-0000-000000000011', '56700000-0000-0000-0000-000000000001');
select is(
  (select (r ->> 'badge')::int
     from jsonb_array_elements(
       amux.list_session_push_targets('56700000-0000-0000-0000-000000000001',
                                      '16700000-0000-0000-0000-000000000012') -> 'recipients') r
    where r ->> 'user_id' = '96700000-0000-0000-0000-000000000011'),
  0,
  'a muted recipient gets no push, so no badge is computed'
);
select is(
  (select (r ->> 'badge')::int
     from jsonb_array_elements(
       amux.list_session_push_targets('56700000-0000-0000-0000-000000000006',
                                      '16700000-0000-0000-0000-000000000012') -> 'recipients') r
    where r ->> 'user_id' = '96700000-0000-0000-0000-000000000011'),
  2,
  'a mute on one session does not lower the badge of a push from another'
);

-- ── Live Activity: agent + pruning ───────────────────────────────────────────
insert into amux.live_activity_tokens (session_id, user_id, device_id, token, updated_at) values
  ('56700000-0000-0000-0000-000000000001', '96700000-0000-0000-0000-000000000012', 'old-ipad',
   'aaaaaaaaaaaaaaaa', now() - interval '13 hours');

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '96700000-0000-0000-0000-000000000011';
select lives_ok(
  $$select amux.upsert_current_user_live_activity_token(
      '56700000-0000-0000-0000-000000000001', 'phone', '0011223344556677',
      '16700000-0000-0000-0000-000000000012')$$,
  'a participant registers an activity token for one agent'
);
select lives_ok(
  $$select amux.upsert_current_user_live_activity_token(
      p_session_id => '56700000-0000-0000-0000-000000000006', p_device_id => 'phone',
      p_token => '0011223344556677')$$,
  'the three-argument call (older FC) still works'
);
select is(
  amux.is_session_participant_any_actor('56700000-0000-0000-0000-000000000001'),
  true,
  'is_session_participant_any_actor: participant'
);
set local request.jwt.claim.sub = '96700000-0000-0000-0000-000000000013';
select is(
  amux.is_session_participant_any_actor('56700000-0000-0000-0000-000000000001'),
  false,
  'is_session_participant_any_actor: teammate outside the session'
);
reset role;

select is(
  (select agent_actor_id from amux.live_activity_tokens
    where session_id = '56700000-0000-0000-0000-000000000001' and device_id = 'phone'),
  '16700000-0000-0000-0000-000000000012'::uuid,
  'the agent is stored'
);
select is(
  (select count(*)::int from amux.live_activity_tokens where device_id = 'old-ipad'),
  0,
  'a row idle for 12h is pruned on the next upsert in its session'
);

select * from finish();
rollback;
