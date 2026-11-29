-- 20261129100000_app_main_session: an app's main session, visitor actions
-- posted into it by the gateway, and the agent's acknowledgement.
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

select plan(25);

-- ── fixtures (session role) ───────────────────────────────────────────────
--   creator  — member of team T, creates app 1, in session S
--   agent    — creator's agent in T, in session S
--   outsider — member of T, not in S, no access to app 1
--   visitor  — an account only: visits the app
insert into public.orgs (id, name) values
  ('00000000-0000-0000-0129-0000000000fa', 'main session org');

insert into auth.users (id, email, aud, role, instance_id) values
  ('00000000-0000-0000-0129-000000000101', 'ms-creator@teamclu.test',  'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('00000000-0000-0000-0129-000000000102', 'daemon.ms@amuxd.run',      'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('00000000-0000-0000-0129-000000000103', 'ms-outsider@teamclu.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('00000000-0000-0000-0129-000000000104', 'ms-visitor@teamclu.test',  'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');

insert into amux.teams (id, slug, name, oid) values
  ('00000000-0000-0000-0129-0000000000a1', 'ms-t', 'MS team', '00000000-0000-0000-0129-0000000000fa');

insert into amux.actors (id, team_id, actor_type, user_id, display_name) values
  ('00000000-0000-0000-0129-000000000201', '00000000-0000-0000-0129-0000000000a1', 'member', '00000000-0000-0000-0129-000000000101', 'Creator'),
  ('00000000-0000-0000-0129-000000000202', '00000000-0000-0000-0129-0000000000a1', 'agent',  '00000000-0000-0000-0129-000000000102', 'Agent'),
  ('00000000-0000-0000-0129-000000000203', '00000000-0000-0000-0129-0000000000a1', 'member', '00000000-0000-0000-0129-000000000103', 'Outsider');
insert into amux.members (id, status) values
  ('00000000-0000-0000-0129-000000000201', 'active'),
  ('00000000-0000-0000-0129-000000000203', 'active');
insert into amux.agents (id, owner_member_id, status) values
  ('00000000-0000-0000-0129-000000000202', '00000000-0000-0000-0129-000000000201', 'active');

insert into amux.apps (id, team_id, created_by_actor_id, name, slug, type, org_id, visibility) values
  ('00000000-0000-0000-0129-000000000301', '00000000-0000-0000-0129-0000000000a1',
   '00000000-0000-0000-0129-000000000201', '账本', 'ms-ledger', 'static_web',
   '00000000-0000-0000-0129-0000000000fa', 'personal');

insert into amux.sessions (id, team_id, created_by_actor_id, mode, title) values
  ('00000000-0000-0000-0129-000000000401', '00000000-0000-0000-0129-0000000000a1',
   '00000000-0000-0000-0129-000000000201', 'collab', '账本 · 主会话');
insert into amux.session_participants (session_id, actor_id) values
  ('00000000-0000-0000-0129-000000000401', '00000000-0000-0000-0129-000000000201'),
  ('00000000-0000-0000-0129-000000000401', '00000000-0000-0000-0129-000000000202');

-- ── the kind ──────────────────────────────────────────────────────────────
select lives_ok($$
  insert into amux.messages (team_id, session_id, kind, content)
  values ('00000000-0000-0000-0129-0000000000a1', '00000000-0000-0000-0129-000000000401', 'app_action', 'kind probe')
$$, 'messages accept kind app_action');
delete from amux.messages where content = 'kind probe';

-- ── privileges ────────────────────────────────────────────────────────────
select ok(not has_function_privilege('authenticated',
  'amux.post_app_action(uuid, uuid, text, text, jsonb, text, text, text, integer)', 'execute'),
  'authenticated cannot post an action: only the gateway (service role) can');
select ok(not has_function_privilege('authenticated',
  'amux.get_app_action_for_visitor(uuid, uuid, uuid)', 'execute'),
  'authenticated cannot read an action as a visitor');
select ok(has_function_privilege('authenticated',
  'amux.ack_app_action(uuid, uuid, text, text, jsonb)', 'execute'),
  'authenticated may call ack (the function checks the level)');

-- ── no main session yet ───────────────────────────────────────────────────
set local role service_role;
select is((select outcome from amux.post_app_action(
  '00000000-0000-0000-0129-000000000301', '00000000-0000-0000-0129-000000000104',
  'ms-visitor@teamclu.test', 'reconcile', '{}'::jsonb, 'c0')),
  'no_main_session', 'an app without a main session refuses actions');
reset role;

-- ── enable ────────────────────────────────────────────────────────────────
select pg_temp.as_user('00000000-0000-0000-0129-000000000103');
select throws_ok($$ select amux.app_agent_enable(
  '00000000-0000-0000-0129-000000000301', '00000000-0000-0000-0129-000000000401',
  '00000000-0000-0000-0129-000000000202') $$,
  '42501', null, 'someone without admin on the app cannot enable it');
reset role;

select pg_temp.as_user('00000000-0000-0000-0129-000000000101');
select throws_ok($$ select amux.app_agent_enable(
  '00000000-0000-0000-0129-000000000301', '00000000-0000-0000-0129-000000000401',
  '00000000-0000-0000-0129-000000000203') $$,
  'P0002', null, 'the answering actor must be an agent');
select lives_ok($$ select amux.app_agent_enable(
  '00000000-0000-0000-0129-000000000301', '00000000-0000-0000-0129-000000000401',
  '00000000-0000-0000-0129-000000000202', '/tmp/ledger-main') $$,
  'the app''s admin enables its main session');
select is((select session_id from amux.app_agent_sessions where app_id = '00000000-0000-0000-0129-000000000301'),
  '00000000-0000-0000-0129-000000000401'::uuid, 'and reads it back');
reset role;
select is((select app_id from amux.sessions where id = '00000000-0000-0000-0129-000000000401'),
  '00000000-0000-0000-0129-000000000301'::uuid, 'enabling links the session to the app');

-- ── post ──────────────────────────────────────────────────────────────────
-- Posted as the session role so the temp table is readable after role
-- switches; that only the service role may call it is asserted above.
create temp table posted on commit drop as
  select * from amux.post_app_action(
    '00000000-0000-0000-0129-000000000301', '00000000-0000-0000-0129-000000000104',
    'ms-visitor@teamclu.test', 'reconcile', '{"month":"2026-11"}'::jsonb, 'c1',
    '/ledger', 'sha256:page', 180);
grant select on posted to authenticated, service_role;
select is((select outcome from posted), 'created', 'an action is created');
select is((select message->>'kind' from posted), 'app_action', 'with an app_action message');
select ok((select message->>'sender_actor_id' from posted) is null, 'whose sender is null');
select is((select message->'metadata'->'mention_actor_ids'->>0 from posted),
  '00000000-0000-0000-0129-000000000202', 'that mentions the answering agent');
select is((select message->'metadata'->'app_action'->'data'->>'month' from posted),
  '2026-11', 'and carries what the page sent');
set local role service_role;
select is((select outcome from amux.post_app_action(
  '00000000-0000-0000-0129-000000000301', '00000000-0000-0000-0129-000000000104',
  'ms-visitor@teamclu.test', 'reconcile', '{}'::jsonb, 'c1')),
  'duplicate', 'the same client id again is the same action');
reset role;

-- ── visibility ────────────────────────────────────────────────────────────
select pg_temp.as_user('00000000-0000-0000-0129-000000000104');
select is((select count(*)::int from amux.app_actions), 1, 'the visitor reads their own action');
reset role;
select pg_temp.as_user('00000000-0000-0000-0129-000000000103');
select is((select count(*)::int from amux.app_actions), 0, 'someone without access reads none');
reset role;

set local role service_role;
select is((amux.get_app_action_for_visitor(
  '00000000-0000-0000-0129-000000000301',
  (select (action->>'id')::uuid from posted),
  '00000000-0000-0000-0129-000000000103'::uuid)), null,
  'the gateway answers nothing to another account');
reset role;

-- ── ack ───────────────────────────────────────────────────────────────────
select pg_temp.as_user('00000000-0000-0000-0129-000000000101');
select is((amux.ack_app_action('00000000-0000-0000-0129-000000000301',
  (select (action->>'id')::uuid from posted), 'done', '已对完')->>'status'),
  'done', 'someone who works on the app finishes the action');
select throws_ok(format($$ select amux.ack_app_action('00000000-0000-0000-0129-000000000301', %L, 'done') $$,
  (select action->>'id' from posted)),
  '55000', null, 'a finished action cannot be acknowledged again');
reset role;

set local role service_role;
select is((amux.get_app_action_for_visitor(
  '00000000-0000-0000-0129-000000000301',
  (select (action->>'id')::uuid from posted),
  '00000000-0000-0000-0129-000000000104'::uuid)->>'reply'), '已对完',
  'the visitor reads the reply');
reset role;

-- ── expiry, disable and the cap ──────────────────────────────────────────
update amux.app_actions set status = 'queued', created_at = now() - interval '25 hours'
 where id = (select (action->>'id')::uuid from posted);
select is((select amux.app_action_effective_status(status, created_at) from amux.app_actions
            where id = (select (action->>'id')::uuid from posted)),
  'expired', 'an action unfinished for a day reads as expired');

update amux.app_agent_sessions set daily_action_cap = 1
 where app_id = '00000000-0000-0000-0129-000000000301';
update amux.app_actions set created_at = now()
 where id = (select (action->>'id')::uuid from posted);
set local role service_role;
select is((select outcome from amux.post_app_action(
  '00000000-0000-0000-0129-000000000301', '00000000-0000-0000-0129-000000000104',
  'ms-visitor@teamclu.test', 'reconcile', '{}'::jsonb, 'c2')),
  'daily_cap', 'the daily cap refuses more actions');
reset role;

select pg_temp.as_user('00000000-0000-0000-0129-000000000101');
select lives_ok($$ select amux.app_agent_disable('00000000-0000-0000-0129-000000000301') $$,
  'the admin disables the main session');
reset role;

select * from finish();
rollback;
