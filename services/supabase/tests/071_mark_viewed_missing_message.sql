-- mark_current_actor_session_viewed ignores a last_read_message_id that is
-- not a message in the session, and still advances last_read_at.

begin;

select plan(13);

insert into auth.users (id, email)
values
  ('97100000-0000-0000-0000-000000000001', 'mark-viewed-reader@example.com'),
  ('97100000-0000-0000-0000-000000000002', 'mark-viewed-other@example.com');

insert into amux.teams (id, slug, name)
values ('07100000-0000-0000-0000-000000000001', 'mark-viewed-missing', 'Mark Viewed Missing');

insert into amux.actors (id, team_id, actor_type, display_name, user_id)
values
  ('17100000-0000-0000-0000-000000000001', '07100000-0000-0000-0000-000000000001', 'member', 'Reader', '97100000-0000-0000-0000-000000000001'),
  ('17100000-0000-0000-0000-000000000002', '07100000-0000-0000-0000-000000000001', 'member', 'Other',  '97100000-0000-0000-0000-000000000002');

insert into amux.members (id, status)
values
  ('17100000-0000-0000-0000-000000000001', 'active'),
  ('17100000-0000-0000-0000-000000000002', 'active');

insert into amux.team_members (id, team_id, member_id, role)
values
  ('27100000-0000-0000-0000-000000000001', '07100000-0000-0000-0000-000000000001', '17100000-0000-0000-0000-000000000001', 'member'),
  ('27100000-0000-0000-0000-000000000002', '07100000-0000-0000-0000-000000000001', '17100000-0000-0000-0000-000000000002', 'member');

-- Past timestamps: last_read_at is now(), and has_unread is last_message_at > last_read_at.
insert into amux.sessions (id, team_id, created_by_actor_id, mode, title, last_message_at, created_at)
values
  ('57100000-0000-0000-0000-000000000001', '07100000-0000-0000-0000-000000000001', '17100000-0000-0000-0000-000000000001', 'collab', 'viewed', '2026-05-17 11:00:00+00', '2026-05-17 10:00:00+00'),
  ('57100000-0000-0000-0000-000000000002', '07100000-0000-0000-0000-000000000001', '17100000-0000-0000-0000-000000000001', 'collab', 'other',  '2026-05-17 11:00:00+00', '2026-05-17 10:00:00+00');

insert into amux.session_participants (session_id, actor_id, role)
values
  ('57100000-0000-0000-0000-000000000001', '17100000-0000-0000-0000-000000000001', 'member'),
  ('57100000-0000-0000-0000-000000000001', '17100000-0000-0000-0000-000000000002', 'member'),
  ('57100000-0000-0000-0000-000000000002', '17100000-0000-0000-0000-000000000001', 'member'),
  ('57100000-0000-0000-0000-000000000002', '17100000-0000-0000-0000-000000000002', 'member');

insert into amux.messages (id, team_id, session_id, sender_actor_id, kind, content, created_at)
values
  ('67100000-0000-0000-0000-000000000001', '07100000-0000-0000-0000-000000000001', '57100000-0000-0000-0000-000000000001', '17100000-0000-0000-0000-000000000002', 'text', 'hello', '2026-05-17 11:00:00+00'),
  ('67100000-0000-0000-0000-000000000002', '07100000-0000-0000-0000-000000000001', '57100000-0000-0000-0000-000000000002', '17100000-0000-0000-0000-000000000002', 'text', 'elsewhere', '2026-05-17 11:00:00+00');

update amux.sessions
set last_message_at = '2026-05-17 11:00:00+00'
where id in (
  '57100000-0000-0000-0000-000000000001',
  '57100000-0000-0000-0000-000000000002'
);

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '97100000-0000-0000-0000-000000000001';

select lives_ok(
  $$ select amux.mark_current_actor_session_viewed(
       '57100000-0000-0000-0000-000000000002',
       '67100000-0000-0000-0000-00000000dead'
     ) $$,
  'a first mark with a missing message id still succeeds'
);

select is(
  (select last_read_message_id from amux.session_read_markers
    where session_id = '57100000-0000-0000-0000-000000000002'
      and actor_id = '17100000-0000-0000-0000-000000000001'),
  null,
  'first missing id inserts a marker with no pin'
);

select ok(
  (select last_read_at > '2026-05-17 11:00:00+00'::timestamptz
     from amux.session_read_markers
    where session_id = '57100000-0000-0000-0000-000000000002'
      and actor_id = '17100000-0000-0000-0000-000000000001'),
  'first missing id still advances last_read_at'
);

select lives_ok(
  $$ select amux.mark_current_actor_session_viewed(
       '57100000-0000-0000-0000-000000000001',
       '67100000-0000-0000-0000-000000000001'
     ) $$,
  'a persisted message id in this session is accepted'
);

select is(
  (select last_read_message_id from amux.session_read_markers
    where session_id = '57100000-0000-0000-0000-000000000001'
      and actor_id = '17100000-0000-0000-0000-000000000001'),
  '67100000-0000-0000-0000-000000000001'::uuid,
  'valid id is pinned on the marker'
);

select lives_ok(
  $$ select amux.mark_current_actor_session_viewed(
       '57100000-0000-0000-0000-000000000001',
       '67100000-0000-0000-0000-00000000dead'
     ) $$,
  'a missing message id still marks the session viewed'
);

select is(
  (select last_read_message_id from amux.session_read_markers
    where session_id = '57100000-0000-0000-0000-000000000001'
      and actor_id = '17100000-0000-0000-0000-000000000001'),
  '67100000-0000-0000-0000-000000000001'::uuid,
  'missing id keeps the previous pinned message'
);

select ok(
  (select last_read_at > '2026-05-17 11:00:00+00'::timestamptz
     from amux.session_read_markers
    where session_id = '57100000-0000-0000-0000-000000000001'
      and actor_id = '17100000-0000-0000-0000-000000000001'),
  'missing id still advances last_read_at'
);

select ok(
  (select not has_unread from amux.list_current_actor_sessions(
     '07100000-0000-0000-0000-000000000001', 50, null, null, null)
    where id = '57100000-0000-0000-0000-000000000001'),
  'missing id still clears has_unread'
);

select lives_ok(
  $$ select amux.mark_current_actor_session_viewed(
       '57100000-0000-0000-0000-000000000001',
       '67100000-0000-0000-0000-000000000002'
     ) $$,
  'an id from another session still marks the session viewed'
);

select is(
  (select last_read_message_id from amux.session_read_markers
    where session_id = '57100000-0000-0000-0000-000000000001'
      and actor_id = '17100000-0000-0000-0000-000000000001'),
  '67100000-0000-0000-0000-000000000001'::uuid,
  'other-session id keeps the previous pinned message'
);

select lives_ok(
  $$ select amux.mark_current_actor_session_viewed(
       '57100000-0000-0000-0000-000000000001',
       null
     ) $$,
  'explicit null still marks the session viewed'
);

select is(
  (select last_read_message_id from amux.session_read_markers
    where session_id = '57100000-0000-0000-0000-000000000001'
      and actor_id = '17100000-0000-0000-0000-000000000001'),
  null,
  'explicit null clears the pinned message id'
);

select * from finish();
rollback;
