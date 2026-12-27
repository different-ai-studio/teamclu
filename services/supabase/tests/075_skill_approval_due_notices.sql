-- 075_skill_approval_due_notices.sql
--
-- Which outcomes owe the original session a message, and how one is leased.
-- docs/specs/2026-12-24-skill-approval-phase1-design.md §4
--
-- Run via:
--   cd services/supabase/tests && ./run.sh 075_skill_approval_due_notices.sql

begin;

select plan(14);

create temporary table fx (team uuid, member uuid, session uuid, action uuid) on commit drop;

do $$
declare
  v_org uuid := gen_random_uuid();
  v_team uuid := gen_random_uuid();
  v_user uuid := gen_random_uuid();
  v_member uuid := gen_random_uuid();
  v_session uuid := gen_random_uuid();
  v_conn uuid := gen_random_uuid();
  v_action uuid := gen_random_uuid();
begin
  insert into public.orgs (id, name) values (v_org, 'Approval Notice');
  insert into amux.teams (id, slug, name, oid)
    values (v_team, 'approval-notice-' || v_team::text, 'Notice', v_org);
  insert into auth.users (id, email, aud, role, instance_id)
    values (v_user, 'approval-notice-' || v_user::text || '@amux.test', 'authenticated',
            'authenticated', '00000000-0000-0000-0000-000000000000');
  insert into amux.actors (id, team_id, actor_type, display_name, user_id)
    values (v_member, v_team, 'member', 'Requester', v_user);
  insert into amux.members (id, status) values (v_member, 'active');
  insert into amux.sessions (id, team_id, created_by_actor_id, mode, title)
    values (v_session, v_team, v_member, 'collab', 'Notice');
  insert into amux.approval_connections (id, team_id, name, base_url, auth_header, secret_ciphertext)
    values (v_conn, v_team, 'CRM', 'https://crm.example.com', 'Authorization', 'sealed');
  insert into amux.approval_actions
    (id, team_id, code, name, params_schema, connection_id, read_request, write_request)
    values (v_action, v_team, 'customer.update_phone', 'Phone', '[]', v_conn, '{}', '{}');
  insert into fx values (v_team, v_member, v_session, v_action);

  insert into amux.approval_requests
    (id, team_id, action_id, action_version, requester_user_id, session_id, params, before_values,
     status, expires_at, execution_started_at)
  select r.id::uuid, v_team, v_action, 1, v_user,
         case when r.in_session then v_session end, '{}', '{}', r.status, r.expires_at, r.started
  from (values
    ('00000000-0000-4000-8000-000000000e01', true,  'pending',   now() - interval '1 minute', null),
    ('00000000-0000-4000-8000-000000000e02', true,  'executing', now() + interval '1 hour', now() - interval '6 minutes'),
    ('00000000-0000-4000-8000-000000000e03', true,  'pending',   now() + interval '1 hour', null),
    ('00000000-0000-4000-8000-000000000e04', false, 'pending',   now() - interval '1 minute', null),
    ('00000000-0000-4000-8000-000000000e05', true,  'executing', now() + interval '1 hour', now()),
    ('00000000-0000-4000-8000-000000000e06', true,  'pending',   now() + interval '1 hour', null),
    ('00000000-0000-4000-8000-000000000e07', true,  'pending',   now() + interval '1 hour', null),
    ('00000000-0000-4000-8000-000000000e08', false, 'pending',   now() + interval '1 hour', null)
  ) as r(id, in_session, status, expires_at, started);
end $$;

-- Decided by a call that announces it itself, and gets two minutes to do so.
select ok(amux.approval_finish('00000000-0000-4000-8000-000000000e05', 'unknown',
  '{"reason":"no_response"}'), 'a normal unknown result finishes');
update amux.approval_requests set status = 'rejected'
  where id in ('00000000-0000-4000-8000-000000000e07', '00000000-0000-4000-8000-000000000e08');
select is((select count(*)::int from amux.approval_requests
            where id in ('00000000-0000-4000-8000-000000000e05', '00000000-0000-4000-8000-000000000e07')
              and notify_due_at = now() + interval '2 minutes'), 2,
  'an executed and a rejected request are owed a notice after a grace period');
select ok((select notify_due_at is null from amux.approval_requests
            where id = '00000000-0000-4000-8000-000000000e08'), 'a decision outside a session owes nothing');
update amux.approval_requests set status = 'executing', execution_started_at = now()
  where id = '00000000-0000-4000-8000-000000000e03';
select ok((select notify_due_at is null from amux.approval_requests
            where id = '00000000-0000-4000-8000-000000000e03'), 'a request being executed owes nothing yet');
-- Voided when an approver clicked: the requester has no submit role.
update amux.approval_requests set status = 'stale',
  result_summary = '{"reason":"requester_role_missing"}'
  where id = '00000000-0000-4000-8000-000000000e06';

create temporary table taken on commit drop as
  select id, status from amux.approval_take_due_notices(50) where team_id = (select team from fx);

select is((select status from taken where id = '00000000-0000-4000-8000-000000000e01'),
  'expired', 'an overdue request is expired and announced without anyone reading it');
select is((select status from taken where id = '00000000-0000-4000-8000-000000000e02'),
  'unknown', 'a stuck execution is announced as unknown');
select is((select status from taken where id = '00000000-0000-4000-8000-000000000e06'),
  'stale', 'a request voided before execution is announced');
select is((select count(*)::int from taken), 3,
  'open, sessionless and just decided requests are not taken');

select is((select count(*)::int from amux.approval_take_due_notices(50)
            where team_id = (select team from fx)), 0, 'a leased notice is not taken twice');

select amux.approval_ack_notice('00000000-0000-4000-8000-000000000e01');
select amux.approval_ack_notice('00000000-0000-4000-8000-000000000e05');
update amux.approval_requests set notify_due_at = now() - interval '1 second'
 where notify_due_at is not null and team_id = (select team from fx);
create temporary table retaken on commit drop as
  select id, status from amux.approval_take_due_notices(50) where team_id = (select team from fx);
select is((select count(*)::int from retaken), 3,
  'an unacknowledged notice comes back, an acknowledged one does not');
select is((select status from retaken where id = '00000000-0000-4000-8000-000000000e07'),
  'rejected', 'a rejection whose announcement failed is retried');
select ok(not exists (select 1 from retaken where id = '00000000-0000-4000-8000-000000000e05'),
  'a decision its call announced is not sent again');

update amux.approval_requests set notify_due_at = now() - interval '1 second',
       updated_at = now() - interval '2 days'
 where notify_due_at is not null and team_id = (select team from fx);
select is((select count(*)::int from amux.approval_take_due_notices(50)
            where team_id = (select team from fx)), 0, 'a notice is given up after a day');

select ok(
  not has_function_privilege('anon', 'amux.approval_take_due_notices(integer)', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_take_due_notices(integer)', 'execute')
  and not has_function_privilege('anon', 'amux.approval_ack_notice(uuid)', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_ack_notice(uuid)', 'execute')
  and has_function_privilege('service_role', 'amux.approval_take_due_notices(integer)', 'execute'),
  'only the service role delivers notices');

select * from finish();
rollback;
