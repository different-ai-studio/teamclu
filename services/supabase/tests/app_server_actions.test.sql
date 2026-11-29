-- 20261129110000_app_server_actions: an app's backend posts actions into its
-- main session with no platform visitor behind them (spec §11).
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

select plan(20);

-- ── fixtures (session role) ───────────────────────────────────────────────
--   creator  — member of team T, creates app 1, in session S
--   agent    — creator's agent in T, in session S
--   outsider — member of T, not in S, no access to app 1
--   visitor  — an account only: visits the app
insert into public.orgs (id, name) values
  ('00000000-0000-0000-0130-0000000000fa', 'server action org');

insert into auth.users (id, email, aud, role, instance_id) values
  ('00000000-0000-0000-0130-000000000101', 'sa-creator@teamclu.test',  'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('00000000-0000-0000-0130-000000000102', 'daemon.sa@amuxd.run',      'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('00000000-0000-0000-0130-000000000103', 'sa-outsider@teamclu.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('00000000-0000-0000-0130-000000000104', 'sa-visitor@teamclu.test',  'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');

insert into amux.teams (id, slug, name, oid) values
  ('00000000-0000-0000-0130-0000000000a1', 'sa-t', 'SA team', '00000000-0000-0000-0130-0000000000fa');

insert into amux.actors (id, team_id, actor_type, user_id, display_name) values
  ('00000000-0000-0000-0130-000000000201', '00000000-0000-0000-0130-0000000000a1', 'member', '00000000-0000-0000-0130-000000000101', 'Creator'),
  ('00000000-0000-0000-0130-000000000202', '00000000-0000-0000-0130-0000000000a1', 'agent',  '00000000-0000-0000-0130-000000000102', 'Agent'),
  ('00000000-0000-0000-0130-000000000203', '00000000-0000-0000-0130-0000000000a1', 'member', '00000000-0000-0000-0130-000000000103', 'Outsider');
insert into amux.members (id, status) values
  ('00000000-0000-0000-0130-000000000201', 'active'),
  ('00000000-0000-0000-0130-000000000203', 'active');
insert into amux.agents (id, owner_member_id, status) values
  ('00000000-0000-0000-0130-000000000202', '00000000-0000-0000-0130-000000000201', 'active');

insert into amux.apps (id, team_id, created_by_actor_id, name, slug, type, org_id, visibility) values
  ('00000000-0000-0000-0130-000000000301', '00000000-0000-0000-0130-0000000000a1',
   '00000000-0000-0000-0130-000000000201', '招聘', 'sa-hiring', 'static_web',
   '00000000-0000-0000-0130-0000000000fa', 'personal');

insert into amux.sessions (id, team_id, created_by_actor_id, mode, title) values
  ('00000000-0000-0000-0130-000000000401', '00000000-0000-0000-0130-0000000000a1',
   '00000000-0000-0000-0130-000000000201', 'collab', '招聘 · 主会话');
insert into amux.session_participants (session_id, actor_id) values
  ('00000000-0000-0000-0130-000000000401', '00000000-0000-0000-0130-000000000201'),
  ('00000000-0000-0000-0130-000000000401', '00000000-0000-0000-0130-000000000202');

-- ── privileges ────────────────────────────────────────────────────────────
select ok(not has_function_privilege('authenticated',
  'amux.post_app_server_action(uuid, text, jsonb, text, text, text)', 'execute'),
  'authenticated cannot post a server action: only the Cloud API (service role) can');
select ok(not has_function_privilege('authenticated',
  'amux.get_app_server_action(uuid, uuid)', 'execute'),
  'authenticated cannot read a server action through the backend read');
select ok(has_function_privilege('authenticated',
  'amux.app_agent_set_server_actions(uuid, boolean)', 'execute'),
  'authenticated may call the switch (the function checks the level)');

-- ── the main session, server actions off ─────────────────────────────────
select pg_temp.as_user('00000000-0000-0000-0130-000000000101');
select lives_ok($$ select amux.app_agent_enable(
  '00000000-0000-0000-0130-000000000301', '00000000-0000-0000-0130-000000000401',
  '00000000-0000-0000-0130-000000000202') $$, 'the admin enables the main session');
reset role;
select is((select server_actions_enabled from amux.app_agent_sessions where app_id = '00000000-0000-0000-0130-000000000301'),
  false, 'server actions start off');

set local role service_role;
select is((select outcome from amux.post_app_server_action(
  '00000000-0000-0000-0130-000000000301', 'resume.evaluate', '{}'::jsonb, 'application-0')),
  'server_actions_off', 'with the switch off the backend is refused');
reset role;

-- ── the switch ────────────────────────────────────────────────────────────
select pg_temp.as_user('00000000-0000-0000-0130-000000000103');
select throws_ok($$ select amux.app_agent_set_server_actions('00000000-0000-0000-0130-000000000301', true) $$,
  '42501', null, 'someone without admin on the app cannot turn it on');
reset role;
select pg_temp.as_user('00000000-0000-0000-0130-000000000101');
select lives_ok($$ select amux.app_agent_set_server_actions('00000000-0000-0000-0130-000000000301', true) $$,
  'the admin turns server actions on');
reset role;

-- ── post ──────────────────────────────────────────────────────────────────
create temp table posted on commit drop as
  select * from amux.post_app_server_action(
    '00000000-0000-0000-0130-000000000301', 'resume.evaluate',
    '{"applicationId":"a-123","fileKey":"resumes/a-123.pdf"}'::jsonb,
    'application-a-123', 'a-123', '张三 · 申请 #123');
grant select on posted to authenticated, service_role;
select is((select outcome from posted), 'created', 'a server action is created');
select is((select action->>'origin' from posted), 'server', 'marked as from the backend');
select ok((select action->>'user_id' from posted) is null, 'with no platform user');
select is((select message->'metadata'->'app_action'->>'origin' from posted), 'server',
  'the message says where it came from');
select is((select message->'metadata'->'app_action'->'subject'->>'label' from posted),
  '张三 · 申请 #123', 'and carries what the app declared');
select ok((select message->>'content' from posted) like '%（App 声明）%',
  'the summary marks the subject as declared by the app');
select is((select message->'metadata'->'mention_actor_ids'->>0 from posted),
  '00000000-0000-0000-0130-000000000202', 'and mentions the answering agent');

set local role service_role;
select is((select outcome from amux.post_app_server_action(
  '00000000-0000-0000-0130-000000000301', 'resume.evaluate', '{}'::jsonb, 'application-a-123')),
  'duplicate', 'the same client id again is the same action, with no second message');
select is((amux.get_app_server_action('00000000-0000-0000-0130-000000000301', (select (action->>'id')::uuid from posted))->>'status'),
  'queued', 'the backend reads its action');
select is((amux.get_app_action_for_visitor('00000000-0000-0000-0130-000000000301',
  (select (action->>'id')::uuid from posted),
  '00000000-0000-0000-0130-000000000104'::uuid)), null,
  'a visitor never reads a server action');
reset role;

-- ── the identity rule and the shared cap ─────────────────────────────────
select throws_ok($$
  insert into amux.app_actions (app_id, session_id, origin, user_id, name, client_id)
  values ('00000000-0000-0000-0130-000000000301', '00000000-0000-0000-0130-000000000401', 'server',
          '00000000-0000-0000-0130-000000000104', 'x', 'bad')
$$, '23514', null, 'a server action cannot claim a platform user');

update amux.app_agent_sessions set daily_action_cap = 2 where app_id = '00000000-0000-0000-0130-000000000301';
select amux.post_app_action('00000000-0000-0000-0130-000000000301', '00000000-0000-0000-0130-000000000104',
  'sa-visitor@teamclu.test', 'apply', '{}'::jsonb, 'page-1');
set local role service_role;
select is((select outcome from amux.post_app_server_action(
  '00000000-0000-0000-0130-000000000301', 'resume.evaluate', '{}'::jsonb, 'application-b')),
  'daily_cap', 'page and server actions share the daily cap');
reset role;

select * from finish();
rollback;
