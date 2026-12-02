-- unread_count / last_read_at / pinned_at on both session list RPCs, and
-- amux.set_current_actor_session_pinned (20261202000000).

begin;

select plan(31);

-- ─── Shape ───────────────────────────────────────────────────────────────────

select has_column('amux', 'session_participants', 'pinned_at', 'session_participants.pinned_at exists');
select col_type_is('amux', 'session_participants', 'pinned_at', 'timestamp with time zone',
                   'pinned_at is timestamptz');
select col_is_null('amux', 'session_participants', 'pinned_at', 'pinned_at is nullable');

select has_function('amux', 'set_current_actor_session_pinned', array['uuid', 'boolean'],
                    'set_current_actor_session_pinned(uuid, boolean) exists');
select ok(
  has_function_privilege('authenticated', 'amux.set_current_actor_session_pinned(uuid, boolean)', 'EXECUTE')
  and not has_function_privilege('anon', 'amux.set_current_actor_session_pinned(uuid, boolean)', 'EXECUTE'),
  'authenticated may pin, anon may not'
);

select ok(
  (select bool_and(pg_get_function_result(p.oid) like '%unread_count integer%'
               and pg_get_function_result(p.oid) like '%last_read_at timestamp with time zone%'
               and pg_get_function_result(p.oid) like '%pinned_at timestamp with time zone%')
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'amux'
      and p.proname in ('list_current_actor_sessions', 'list_current_actor_sessions_v2')),
  'both list RPCs return unread_count, last_read_at and pinned_at'
);

-- ─── Fixture ─────────────────────────────────────────────────────────────────
-- Reader and Other share three sessions; Outsider is on no team.

insert into public.orgs (id, name)
values ('06500000-0000-0000-0000-000000000099', 'Unread count org');

insert into auth.users (id, email) values
  ('96500000-0000-0000-0000-000000000011', 'unread-reader@example.com'),
  ('96500000-0000-0000-0000-000000000012', 'unread-other@example.com'),
  ('96500000-0000-0000-0000-000000000013', 'unread-outsider@example.com');

insert into amux.teams (id, slug, name, oid) values
  ('06500000-0000-0000-0000-000000000011', 'unread-count', 'Unread Count',
   '06500000-0000-0000-0000-000000000099');

insert into amux.actors (id, team_id, actor_type, display_name, user_id) values
  ('16500000-0000-0000-0000-000000000011', '06500000-0000-0000-0000-000000000011', 'member', 'Reader', '96500000-0000-0000-0000-000000000011'),
  ('16500000-0000-0000-0000-000000000012', '06500000-0000-0000-0000-000000000011', 'member', 'Other',  '96500000-0000-0000-0000-000000000012');

insert into amux.members (id, status) values
  ('16500000-0000-0000-0000-000000000011', 'active'),
  ('16500000-0000-0000-0000-000000000012', 'active');

insert into amux.team_members (id, team_id, member_id, role) values
  ('26500000-0000-0000-0000-000000000011', '06500000-0000-0000-0000-000000000011', '16500000-0000-0000-0000-000000000011', 'member'),
  ('26500000-0000-0000-0000-000000000012', '06500000-0000-0000-0000-000000000011', '16500000-0000-0000-0000-000000000012', 'member');

-- s1: read at 10:00, then mixed traffic.  s2: never read, 120 messages.
-- s3: read after its last message.  s4: Other's alone.
insert into amux.sessions (id, team_id, created_by_actor_id, mode, title, created_at, source) values
  ('56500000-0000-0000-0000-000000000001', '06500000-0000-0000-0000-000000000011', '16500000-0000-0000-0000-000000000011', 'collab', 'mixed',     '2026-12-01 08:00:00+00', 'user'),
  ('56500000-0000-0000-0000-000000000002', '06500000-0000-0000-0000-000000000011', '16500000-0000-0000-0000-000000000011', 'collab', 'flood',     '2026-12-01 08:00:00+00', 'user'),
  ('56500000-0000-0000-0000-000000000003', '06500000-0000-0000-0000-000000000011', '16500000-0000-0000-0000-000000000011', 'collab', 'caught up', '2026-12-01 08:00:00+00', 'user'),
  ('56500000-0000-0000-0000-000000000004', '06500000-0000-0000-0000-000000000011', '16500000-0000-0000-0000-000000000012', 'collab', 'not mine',  '2026-12-01 08:00:00+00', 'user');

insert into amux.session_participants (session_id, actor_id) values
  ('56500000-0000-0000-0000-000000000001', '16500000-0000-0000-0000-000000000011'),
  ('56500000-0000-0000-0000-000000000001', '16500000-0000-0000-0000-000000000012'),
  ('56500000-0000-0000-0000-000000000002', '16500000-0000-0000-0000-000000000011'),
  ('56500000-0000-0000-0000-000000000002', '16500000-0000-0000-0000-000000000012'),
  ('56500000-0000-0000-0000-000000000003', '16500000-0000-0000-0000-000000000011'),
  ('56500000-0000-0000-0000-000000000003', '16500000-0000-0000-0000-000000000012'),
  ('56500000-0000-0000-0000-000000000004', '16500000-0000-0000-0000-000000000012');

insert into amux.messages (team_id, session_id, sender_actor_id, kind, content, created_at) values
  -- s1: one before the marker, then 3 from Other, 1 own, 1 system after it
  ('06500000-0000-0000-0000-000000000011', '56500000-0000-0000-0000-000000000001', '16500000-0000-0000-0000-000000000012', 'text',        'old',    '2026-12-01 09:00:00+00'),
  ('06500000-0000-0000-0000-000000000011', '56500000-0000-0000-0000-000000000001', '16500000-0000-0000-0000-000000000012', 'text',        'one',    '2026-12-01 10:01:00+00'),
  ('06500000-0000-0000-0000-000000000011', '56500000-0000-0000-0000-000000000001', '16500000-0000-0000-0000-000000000012', 'agent_reply', 'two',    '2026-12-01 10:02:00+00'),
  ('06500000-0000-0000-0000-000000000011', '56500000-0000-0000-0000-000000000001', '16500000-0000-0000-0000-000000000011', 'text',        'mine',   '2026-12-01 10:03:00+00'),
  ('06500000-0000-0000-0000-000000000011', '56500000-0000-0000-0000-000000000001', null,                                   'system',      'joined', '2026-12-01 10:04:00+00'),
  ('06500000-0000-0000-0000-000000000011', '56500000-0000-0000-0000-000000000001', '16500000-0000-0000-0000-000000000012', 'text',        'three',  '2026-12-01 10:05:00+00'),
  -- s3: everything before the marker
  ('06500000-0000-0000-0000-000000000011', '56500000-0000-0000-0000-000000000003', '16500000-0000-0000-0000-000000000012', 'text',        'seen',   '2026-12-01 09:30:00+00');

insert into amux.messages (team_id, session_id, sender_actor_id, kind, content, created_at)
select '06500000-0000-0000-0000-000000000011', '56500000-0000-0000-0000-000000000002',
       '16500000-0000-0000-0000-000000000012', 'text', 'flood ' || g,
       '2026-12-01 09:00:00+00'::timestamptz + make_interval(secs => g)
  from generate_series(1, 120) g;

-- Pin last_message_at explicitly: whatever triggers maintain it, the test
-- should not depend on their timing.
update amux.sessions set last_message_at = '2026-12-01 10:05:00+00' where id = '56500000-0000-0000-0000-000000000001';
update amux.sessions set last_message_at = '2026-12-01 09:02:00+00' where id = '56500000-0000-0000-0000-000000000002';
update amux.sessions set last_message_at = '2026-12-01 09:30:00+00' where id = '56500000-0000-0000-0000-000000000003';

insert into amux.session_read_markers (session_id, team_id, actor_id, last_read_at) values
  ('56500000-0000-0000-0000-000000000001', '06500000-0000-0000-0000-000000000011', '16500000-0000-0000-0000-000000000011', '2026-12-01 10:00:00+00'),
  ('56500000-0000-0000-0000-000000000003', '06500000-0000-0000-0000-000000000011', '16500000-0000-0000-0000-000000000011', '2026-12-01 11:00:00+00');

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '96500000-0000-0000-0000-000000000011';

-- ─── Unread count (v1 — iOS) ─────────────────────────────────────────────────

select is(
  (select unread_count from amux.list_current_actor_sessions('06500000-0000-0000-0000-000000000011')
    where id = '56500000-0000-0000-0000-000000000001'),
  3,
  'v1: counts only others'' non-system messages after the marker'
);
select is(
  (select last_read_at from amux.list_current_actor_sessions('06500000-0000-0000-0000-000000000011')
    where id = '56500000-0000-0000-0000-000000000001'),
  '2026-12-01 10:00:00+00'::timestamptz,
  'v1: last_read_at is the caller''s marker'
);
select is(
  (select unread_count from amux.list_current_actor_sessions('06500000-0000-0000-0000-000000000011')
    where id = '56500000-0000-0000-0000-000000000002'),
  100,
  'v1: count is capped at 100'
);
select ok(
  (select last_read_at is null and has_unread
     from amux.list_current_actor_sessions('06500000-0000-0000-0000-000000000011')
    where id = '56500000-0000-0000-0000-000000000002'),
  'v1: no marker reads as unread with a NULL last_read_at'
);
select ok(
  (select unread_count = 0 and not has_unread
     from amux.list_current_actor_sessions('06500000-0000-0000-0000-000000000011')
    where id = '56500000-0000-0000-0000-000000000003'),
  'v1: a caught-up session counts 0'
);
select is(
  (select count(*)::int from amux.list_current_actor_sessions('06500000-0000-0000-0000-000000000011')),
  3,
  'v1: the list itself is unchanged (participant sessions only)'
);

-- ─── Unread count (v2 — desktop) ─────────────────────────────────────────────

select is(
  (select unread_count from amux.list_current_actor_sessions_v2('06500000-0000-0000-0000-000000000011', 'regular')
    where id = '56500000-0000-0000-0000-000000000001'),
  3,
  'v2: same count as v1'
);
select is(
  (select unread_count from amux.list_current_actor_sessions_v2('06500000-0000-0000-0000-000000000011', 'regular')
    where id = '56500000-0000-0000-0000-000000000002'),
  100,
  'v2: count is capped at 100'
);
select ok(
  (select last_read_at is null
     from amux.list_current_actor_sessions_v2('06500000-0000-0000-0000-000000000011', 'regular')
    where id = '56500000-0000-0000-0000-000000000002'),
  'v2: last_read_at is NULL, not -infinity, without a marker'
);
select ok(
  (select unread_count = 0 and not has_unread and not has_mention
     from amux.list_current_actor_sessions_v2('06500000-0000-0000-0000-000000000011', 'regular')
    where id = '56500000-0000-0000-0000-000000000003'),
  'v2: a caught-up session counts 0'
);

-- ─── The count helper is not an oracle ───────────────────────────────────────
-- It is SECURITY DEFINER (RLS per message row made v1 20x slower), so its own
-- guard is what stops a caller counting someone else's messages.

select is(
  amux.session_unread_count('56500000-0000-0000-0000-000000000001', null, '16500000-0000-0000-0000-000000000011'),
  4,
  'counts for the caller''s own actor in a session they are in'
);
select is(
  amux.session_unread_count('56500000-0000-0000-0000-000000000001', null, '16500000-0000-0000-0000-000000000012'),
  0,
  'answers 0 when asked as another user''s actor'
);
select is(
  amux.session_unread_count('56500000-0000-0000-0000-000000000004', null, '16500000-0000-0000-0000-000000000011'),
  0,
  'answers 0 for a session the caller is not in'
);

-- ─── Pin ─────────────────────────────────────────────────────────────────────

select ok(
  amux.set_current_actor_session_pinned('56500000-0000-0000-0000-000000000001', true) is not null,
  'pinning returns the pin time'
);
select is(
  amux.set_current_actor_session_pinned('56500000-0000-0000-0000-000000000001', true),
  (select pinned_at from amux.list_current_actor_sessions('06500000-0000-0000-0000-000000000011')
    where id = '56500000-0000-0000-0000-000000000001'),
  'pinning again keeps the original time, and v1 returns it'
);
select ok(
  (select pinned_at is not null
     from amux.list_current_actor_sessions_v2('06500000-0000-0000-0000-000000000011', 'regular')
    where id = '56500000-0000-0000-0000-000000000001'),
  'v2 returns the pin'
);
select is(
  (select count(*)::int from amux.list_current_actor_sessions('06500000-0000-0000-0000-000000000011')
    where pinned_at is not null),
  1,
  'only the pinned session carries pinned_at'
);
select throws_ok(
  $$select amux.set_current_actor_session_pinned('56500000-0000-0000-0000-000000000004', true)$$,
  '42501',
  'not a session participant',
  'cannot pin a team session you are not in'
);
select throws_ok(
  $$select amux.set_current_actor_session_pinned('56500000-0000-0000-0000-0000000000ff', true)$$,
  'P0002',
  'session not found',
  'unknown session is not found'
);
select throws_ok(
  $$select amux.set_current_actor_session_pinned('56500000-0000-0000-0000-000000000001', null)$$,
  '22023',
  'set_current_actor_session_pinned requires p_pinned',
  'p_pinned is required'
);

-- Other's view of the same session is untouched by Reader's pin.
set local request.jwt.claim.sub = '96500000-0000-0000-0000-000000000012';
select ok(
  (select pinned_at is null
     from amux.list_current_actor_sessions('06500000-0000-0000-0000-000000000011')
    where id = '56500000-0000-0000-0000-000000000001'),
  'a pin is per person: the other participant does not see it'
);
select is(
  (select unread_count from amux.list_current_actor_sessions('06500000-0000-0000-0000-000000000011')
    where id = '56500000-0000-0000-0000-000000000001'),
  1,
  'the other participant''s count excludes their own messages (only Reader''s "mine")'
);

-- An outsider cannot probe session ids.
set local request.jwt.claim.sub = '96500000-0000-0000-0000-000000000013';
select throws_ok(
  $$select amux.set_current_actor_session_pinned('56500000-0000-0000-0000-000000000001', true)$$,
  'P0002',
  'session not found',
  'outsider gets not-found, not forbidden'
);

-- Unpin.
set local request.jwt.claim.sub = '96500000-0000-0000-0000-000000000011';
select ok(
  amux.set_current_actor_session_pinned('56500000-0000-0000-0000-000000000001', false) is null,
  'unpinning returns NULL'
);
select is(
  (select count(*)::int from amux.list_current_actor_sessions('06500000-0000-0000-0000-000000000011')
    where pinned_at is not null),
  0,
  'after unpinning nothing is pinned'
);

select * from finish();
rollback;
