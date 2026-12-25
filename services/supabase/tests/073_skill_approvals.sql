-- 073_skill_approvals.sql
--
-- Skill approvals phase 1: docs/specs/2026-12-24-skill-approval-phase1-design.md
--
-- Run via:
--   cd services/supabase/tests && ./run.sh 073_skill_approvals.sql

begin;

select plan(43);

create or replace function pg_temp.as_user(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_user::text, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;

create or replace function pg_temp.as_service()
returns void language plpgsql as $$
begin
  perform set_config('role', 'service_role', true);
end;
$$;

select has_table('amux', 'approval_connections', 'approval_connections exists');
select has_table('amux', 'approval_actions', 'approval_actions exists');
select has_table('amux', 'approval_action_roles', 'approval_action_roles exists');
select has_table('amux', 'approval_requests', 'approval_requests exists');

-- ── Fixtures ────────────────────────────────────────────────────────────────
-- org O, teams A and B. In A: requester (客服), lead (客服主管), outsider (no
-- role), agent account carrying the lead role. In B: lead_b (客服主管 of the
-- same org, but not a member of A).
create temporary table fx (
  org_id uuid, other_org uuid, team_a uuid, team_b uuid,
  role_cs uuid, role_lead uuid, role_other_org uuid,
  requester uuid, requester_actor uuid,
  lead uuid, lead_actor uuid,
  outsider uuid, outsider_actor uuid,
  agent_user uuid, agent_actor uuid,
  lead_b uuid, lead_b_actor uuid,
  connection_id uuid, action_id uuid
) on commit drop;
grant select on fx to anon, authenticated, service_role;

do $$
declare
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_a uuid := gen_random_uuid();
  v_b uuid := gen_random_uuid();
  v_cs uuid := gen_random_uuid();
  v_lead_role uuid := gen_random_uuid();
  v_other_role uuid := gen_random_uuid();
  v_req uuid := gen_random_uuid();   v_req_a uuid := gen_random_uuid();
  v_lead uuid := gen_random_uuid();  v_lead_a uuid := gen_random_uuid();
  v_out uuid := gen_random_uuid();   v_out_a uuid := gen_random_uuid();
  v_agent uuid := gen_random_uuid(); v_agent_a uuid := gen_random_uuid();
  v_lb uuid := gen_random_uuid();    v_lb_a uuid := gen_random_uuid();
  v_conn uuid := gen_random_uuid();
  v_action uuid := gen_random_uuid();
begin
  insert into public.orgs (id, name) values
    (v_org, 'Approval Fixture'), (v_other_org, 'Approval Other Org');
  insert into amux.teams (id, slug, name, oid) values
    (v_a, 'approval-a-' || v_a::text, 'Team A', v_org),
    (v_b, 'approval-b-' || v_b::text, 'Team B', v_org);

  insert into public.roles (id, org_id, name, code) values
    (v_cs, v_org, '客服', 'cs_fixture'),
    (v_lead_role, v_org, '客服主管', 'cs_lead_fixture'),
    (v_other_role, v_other_org, '别家主管', 'cs_lead_fixture');

  insert into auth.users (id, email, aud, role, instance_id)
  select u, 'approval-' || u::text || '@amux.test', 'authenticated', 'authenticated',
         '00000000-0000-0000-0000-000000000000'
  from unnest(array[v_req, v_lead, v_out, v_agent, v_lb]) as u
  on conflict do nothing;

  insert into amux.actors (id, team_id, actor_type, display_name, user_id) values
    (v_req_a, v_a, 'member', 'Requester', v_req),
    (v_lead_a, v_a, 'member', 'Lead', v_lead),
    (v_out_a, v_a, 'member', 'Outsider', v_out),
    (v_agent_a, v_a, 'agent', 'CS Agent', v_agent),
    (v_lb_a, v_b, 'member', 'Lead B', v_lb);
  insert into amux.members (id, status) values
    (v_req_a, 'active'), (v_lead_a, 'active'), (v_out_a, 'active'), (v_lb_a, 'active');
  insert into amux.agents (id, owner_member_id, visibility, status)
    values (v_agent_a, v_lead_a, 'team', 'active');

  insert into amux.org_roles_users (user_id, role_id, org_id, status) values
    (v_req, v_cs, v_org, 'active'),
    (v_lead, v_lead_role, v_org, 'active'),
    (v_agent, v_lead_role, v_org, 'active'),
    (v_lb, v_lead_role, v_org, 'active');

  insert into amux.approval_connections (id, team_id, name, base_url, auth_header, secret_ciphertext)
    values (v_conn, v_a, '客户系统', 'https://crm.example.com/api', 'Authorization', 'sealed');
  insert into amux.approval_actions
    (id, team_id, code, name, params_schema, connection_id, read_request, write_request)
  values (v_action, v_a, 'customer.update_phone', '修改客户手机号',
    '[{"name":"customerId","label":"客户编号","type":"string","required":true}]',
    v_conn,
    '{"method":"GET","path":"/customers/{customerId}","fields":{"phone":"phone"}}',
    '{"method":"PATCH","path":"/customers/{customerId}","body":{"phone":"{phone}"}}');
  insert into amux.approval_action_roles (action_id, role_id, ability) values
    (v_action, v_cs, 'submit'), (v_action, v_lead_role, 'approve');

  insert into fx values (v_org, v_other_org, v_a, v_b, v_cs, v_lead_role, v_other_role,
    v_req, v_req_a, v_lead, v_lead_a, v_out, v_out_a, v_agent, v_agent_a,
    v_lb, v_lb_a, v_conn, v_action);
end $$;

-- ── Table access ───────────────────────────────────────────────────────────
select pg_temp.as_user((select requester from fx));
select throws_ok(
  'select count(*) from amux.approval_requests',
  '42501', null, 'authenticated cannot read approval_requests');
select throws_ok(
  'select count(*) from amux.approval_connections',
  '42501', null, 'authenticated cannot read approval_connections');
reset role;
select set_config('request.jwt.claims', '', true);

-- ── Same-org / same-team triggers ───────────────────────────────────────────
select throws_ok(
  format($q$insert into amux.approval_action_roles (action_id, role_id, ability)
            values (%L, %L, 'approve')$q$,
         (select action_id from fx), (select role_other_org from fx)),
  '23514', null, 'a role from another org is rejected');

select throws_ok(
  format($q$update amux.approval_actions set team_id = %L where id = %L$q$,
         (select team_b from fx), (select action_id from fx)),
  '23514', null, 'an action cannot use a connection of another team');

select throws_ok(
  format($q$insert into amux.approval_requests
            (team_id, action_id, action_version, requester_user_id, params, before_values, expires_at)
            values (%L, %L, 1, %L, '{}'::jsonb, '{}'::jsonb, now() + interval '1 day')$q$,
         (select team_b from fx), (select action_id from fx), (select requester from fx)),
  '23514', null, 'a request cannot point at another team''s action');

-- ── service_role writes ────────────────────────────────────────────────────
select pg_temp.as_service();
select lives_ok(
  format($q$insert into amux.approval_actions
            (team_id, code, name, params_schema, connection_id, read_request, write_request)
            values (%L, 'customer.update_email', '修改客户邮箱',
              '[{"name":"customerId","type":"string","required":true}]',
              %L,
              '{"method":"GET","path":"/customers/{customerId}"}',
              '{"method":"PATCH","path":"/customers/{customerId}"}')$q$,
         (select team_a from fx), (select connection_id from fx)),
  'service_role can insert a same-team action');
select lives_ok(
  format($q$insert into amux.approval_action_roles (action_id, role_id, ability)
            select a.id, %L, 'submit'
              from amux.approval_actions a
             where a.team_id = %L and a.code = 'customer.update_email'$q$,
         (select role_cs from fx), (select team_a from fx)),
  'service_role can insert a same-org grant');
reset role;

-- ── Eligibility ─────────────────────────────────────────────────────────────
select is(amux.approval_member_reason((select team_a from fx), (select requester from fx),
  (select action_id from fx), 'submit'), null, 'requester with 客服 may submit');
select is(amux.approval_member_reason((select team_a from fx), (select lead from fx),
  (select action_id from fx), 'approve'), null, 'lead with 客服主管 may approve');
select is(amux.approval_member_reason((select team_a from fx), (select outsider from fx),
  (select action_id from fx), 'submit'), 'role_missing', 'member without the role may not submit');
select is(amux.approval_member_reason((select team_a from fx), (select agent_user from fx),
  (select action_id from fx), 'approve'), 'not_team_member',
  'an agent account with a copied role is not an approver');
select is(amux.approval_member_reason((select team_a from fx), (select lead_b from fx),
  (select action_id from fx), 'approve'), 'not_team_member',
  'a lead of another team in the same org is not an approver');

update amux.org_roles_users set status = 'inactive'
 where user_id = (select requester from fx);
select is(amux.approval_member_reason((select team_a from fx), (select requester from fx),
  (select action_id from fx), 'submit'), 'role_missing', 'an inactive binding does not count');
update amux.org_roles_users set status = 'active'
 where user_id = (select requester from fx);

select ok(amux.approval_has_other_approver((select team_a from fx), (select action_id from fx),
  (select requester from fx)), 'the action has an eligible approver');
select ok(amux.approval_has_other_approver((select team_a from fx), (select action_id from fx),
  (select lead from fx)), 'the only lead still counts as an eligible approver');

-- ── Transitions ─────────────────────────────────────────────────────────────
insert into amux.approval_requests
  (id, team_id, action_id, action_version, requester_user_id, params, before_values, expires_at)
values
  ('00000000-0000-4000-8000-000000000001', (select team_a from fx), (select action_id from fx), 1,
   (select requester from fx), '{"customerId":"C001","phone":"13900000000"}',
   '{"phone":"13800000000"}', now() + interval '24 hours'),
  ('00000000-0000-4000-8000-000000000002', (select team_a from fx), (select action_id from fx), 1,
   (select requester from fx), '{}', '{}', now() - interval '1 minute');

select is(amux.approval_claim_execution('00000000-0000-4000-8000-000000000001',
  (select requester from fx), (select requester_actor from fx), null),
  'approver_role_missing', 'the requester without the approver role cannot approve');
select is(amux.approval_claim_execution('00000000-0000-4000-8000-000000000001',
  (select outsider from fx), (select outsider_actor from fx), null),
  'approver_role_missing', 'a member without the approver role cannot approve');
select is(amux.approval_claim_execution('00000000-0000-4000-8000-000000000001',
  (select lead from fx), (select lead_actor from fx), 'ok'),
  'claimed', 'the lead claims execution');
select is(amux.approval_claim_execution('00000000-0000-4000-8000-000000000001',
  (select lead from fx), (select lead_actor from fx), 'ok'),
  'not_pending', 'a second click claims nothing');
select is(amux.approval_claim_execution('00000000-0000-4000-8000-000000000002',
  (select lead from fx), (select lead_actor from fx), null),
  'expired', 'an expired request cannot be approved');
select ok(amux.approval_finish('00000000-0000-4000-8000-000000000001', 'succeeded', '{}'),
  'executing finishes once');
select ok(not amux.approval_finish('00000000-0000-4000-8000-000000000001', 'failed', '{}'),
  'a finished request cannot be finished again');

insert into amux.org_roles_users (user_id, role_id, org_id, status)
values ((select requester from fx), (select role_lead from fx), (select org_id from fx), 'active');
insert into amux.approval_requests
  (id, team_id, action_id, action_version, requester_user_id, params, before_values, expires_at)
values
  ('00000000-0000-4000-8000-000000000003', (select team_a from fx), (select action_id from fx), 1,
   (select requester from fx), '{"customerId":"C001","phone":"13900000000"}',
   '{"phone":"13800000000"}', now() + interval '24 hours');
select is(amux.approval_claim_execution('00000000-0000-4000-8000-000000000003',
  (select requester from fx), (select requester_actor from fx), 'self'),
  'claimed', 'the requester with the approver role can approve their own request');
insert into amux.approval_requests
  (id, team_id, action_id, action_version, requester_user_id, params, before_values, expires_at)
values
  ('00000000-0000-4000-8000-000000000004', (select team_a from fx), (select action_id from fx), 1,
   (select requester from fx), '{"customerId":"C001","phone":"13900000000"}',
   '{"phone":"13800000000"}', now() + interval '24 hours');
select is(amux.approval_reject('00000000-0000-4000-8000-000000000004',
  (select requester from fx), (select requester_actor from fx), 'no'),
  'rejected', 'the requester with the approver role can reject their own request');

-- ── Trigger resolution ──────────────────────────────────────────────────────
insert into amux.sessions (id, team_id, created_by_actor_id, primary_agent_id, mode, title)
values
  ('00000000-0000-4000-8000-0000000000a1', (select team_a from fx), (select requester_actor from fx),
   (select agent_actor from fx), 'collab', 'Approval A'),
  ('00000000-0000-4000-8000-0000000000a2', (select team_a from fx), (select requester_actor from fx),
   (select agent_actor from fx), 'collab', 'Approval A other'),
  ('00000000-0000-4000-8000-0000000000b1', (select team_b from fx), (select lead_b_actor from fx),
   null, 'collab', 'Approval B');

insert into amux.session_participants (session_id, actor_id) values
  ('00000000-0000-4000-8000-0000000000a1', (select requester_actor from fx)),
  ('00000000-0000-4000-8000-0000000000a1', (select agent_actor from fx)),
  ('00000000-0000-4000-8000-0000000000a2', (select requester_actor from fx)),
  ('00000000-0000-4000-8000-0000000000b1', (select lead_b_actor from fx));

insert into amux.messages (id, team_id, session_id, sender_actor_id, kind, content, created_at) values
  ('00000000-0000-4000-8000-0000000000c1', (select team_a from fx),
   '00000000-0000-4000-8000-0000000000a1', (select requester_actor from fx),
   'text', 'please change the phone', now()),
  ('00000000-0000-4000-8000-0000000000c2', (select team_a from fx),
   '00000000-0000-4000-8000-0000000000a2', (select requester_actor from fx),
   'text', 'other session', now()),
  ('00000000-0000-4000-8000-0000000000c3', (select team_b from fx),
   '00000000-0000-4000-8000-0000000000b1', (select lead_b_actor from fx),
   'text', 'other team', now()),
  ('00000000-0000-4000-8000-0000000000c4', (select team_a from fx),
   '00000000-0000-4000-8000-0000000000a1', (select requester_actor from fx),
   'system', 'not text', now()),
  ('00000000-0000-4000-8000-0000000000c5', (select team_a from fx),
   '00000000-0000-4000-8000-0000000000a1', (select requester_actor from fx),
   'text', 'too old', now() - interval '3 hours'),
  ('00000000-0000-4000-8000-0000000000c6', (select team_a from fx),
   '00000000-0000-4000-8000-0000000000a1', (select agent_actor from fx),
   'text', 'agent said this', now());

select is(
  (select reason from amux.approval_resolve_trigger(
    (select team_a from fx), (select requester_actor from fx),
    '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000c1')),
  'agent_not_in_session', 'a member caller is not an agent in the session');
select is(
  (select reason from amux.approval_resolve_trigger(
    (select team_a from fx), (select agent_actor from fx),
    '00000000-0000-4000-8000-0000000000a2', '00000000-0000-4000-8000-0000000000c2')),
  'agent_not_in_session', 'an agent that is not in the session cannot resolve a trigger');
select is(
  (select reason from amux.approval_resolve_trigger(
    (select team_a from fx), (select agent_actor from fx),
    '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000c2')),
  'message_not_found', 'a message from another session is not a trigger');
select is(
  (select reason from amux.approval_resolve_trigger(
    (select team_a from fx), (select agent_actor from fx),
    '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000c3')),
  'message_not_found', 'a message from another team is not a trigger');
select is(
  (select reason from amux.approval_resolve_trigger(
    (select team_a from fx), (select agent_actor from fx),
    '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000c4')),
  'message_not_found', 'a non-text message is not a trigger');
select is(
  (select reason from amux.approval_resolve_trigger(
    (select team_a from fx), (select agent_actor from fx),
    '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000c5')),
  'message_too_old', 'a message older than 2 hours is not a trigger');
select is(
  (select reason from amux.approval_resolve_trigger(
    (select team_a from fx), (select agent_actor from fx),
    '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000c6')),
  'sender_not_member', 'an agent sender is not a requester');
select is(
  (select user_id from amux.approval_resolve_trigger(
    (select team_a from fx), (select agent_actor from fx),
    '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000c1')),
  (select requester from fx), 'a recent human text in the agent session resolves the requester');

select ok(
  not has_function_privilege('anon', 'amux.approval_member_reason(uuid,uuid,uuid,text)', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_member_reason(uuid,uuid,uuid,text)', 'execute')
  and not has_function_privilege('anon', 'amux.approval_has_other_approver(uuid,uuid,uuid)', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_has_other_approver(uuid,uuid,uuid)', 'execute')
  and not has_function_privilege('anon', 'amux.approval_resolve_trigger(uuid,uuid,uuid,uuid)', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_resolve_trigger(uuid,uuid,uuid,uuid)', 'execute')
  and not has_function_privilege('anon', 'amux.approval_claim_execution(uuid,uuid,uuid,text)', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_claim_execution(uuid,uuid,uuid,text)', 'execute')
  and not has_function_privilege('anon', 'amux.approval_reject(uuid,uuid,uuid,text)', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_reject(uuid,uuid,uuid,text)', 'execute')
  and not has_function_privilege('anon', 'amux.approval_finish(uuid,text,jsonb)', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_finish(uuid,text,jsonb)', 'execute')
  and not has_function_privilege('anon', 'amux.approval_settle(uuid)', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_settle(uuid)', 'execute')
  and not has_function_privilege('anon', 'amux.approval_replace_action_roles(uuid,uuid[],uuid[],uuid)', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_replace_action_roles(uuid,uuid[],uuid[],uuid)', 'execute')
  and has_function_privilege('service_role', 'amux.approval_replace_action_roles(uuid,uuid[],uuid[],uuid)', 'execute'),
  'anon and authenticated cannot execute approval_* functions');

-- ── Atomic role replace ─────────────────────────────────────────────────────
select lives_ok(
  format($q$select amux.approval_replace_action_roles(%L, array[%L]::uuid[], array[%L]::uuid[], %L)$q$,
         (select action_id from fx), (select role_cs from fx), (select role_lead from fx),
         (select lead_actor from fx)),
  'service replace writes the requested grants');
select is(
  (select count(*)::int from amux.approval_action_roles where action_id = (select action_id from fx)),
  2, 'replace leaves exactly the requested grants');

select throws_ok(
  format($q$select amux.approval_replace_action_roles(%L, array[%L]::uuid[], array[%L]::uuid[], %L)$q$,
         (select action_id from fx), (select role_cs from fx), (select role_other_org from fx),
         (select lead_actor from fx)),
  '23514', null, 'a foreign-org role is rejected');
select is(
  (select count(*)::int from amux.approval_action_roles
    where action_id = (select action_id from fx) and ability = 'approve'
      and role_id = (select role_lead from fx)),
  1, 'a failed replace leaves the previous approve grant');

select throws_ok(
  format($q$select amux.approval_replace_action_roles(%L, array[%L]::uuid[], array[%L]::uuid[], %L)$q$,
         (select action_id from fx), (select role_cs from fx),
         '00000000-0000-4000-8000-000000000099', (select lead_actor from fx)),
  '23514', null, 'an unknown role is rejected');
select is(
  (select count(*)::int from amux.approval_action_roles
    where action_id = (select action_id from fx) and ability = 'submit'
      and role_id = (select role_cs from fx)),
  1, 'an unknown-role replace leaves the previous submit grant');

select * from finish();
rollback;
