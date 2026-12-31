-- 080_approval_token_calls.sql
--
-- Token connections after the token is signed: the record of each token, the
-- email a token names, and a request that waits for the agent's machine once
-- it is approved.
--
-- Run via:
--   cd services/supabase/tests && ./run.sh 080_approval_token_calls.sql

begin;

select plan(46);

create or replace function pg_temp.as_user(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_user::text, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;

create or replace function pg_temp.as_admin()
returns void language plpgsql as $$
begin
  perform set_config('role', 'supabase_admin', true);
end;
$$;

-- ── Fixtures ────────────────────────────────────────────────────────────────
-- One team with a token connection (crm) and a forwarding one (erp). The
-- requester asks through the agent; the lead holds the role that approves
-- requests of crm.
create temporary table fx (
  org_id uuid, team_id uuid, role_lead uuid,
  requester uuid, requester_actor uuid,
  lead uuid, lead_actor uuid,
  agent_actor uuid, other_agent_actor uuid,
  token_conn uuid, token_action uuid,
  forward_conn uuid, forward_action uuid,
  session_id uuid
) on commit drop;
grant select on fx to anon, authenticated, service_role;

do $$
declare
  v_org uuid := gen_random_uuid();
  v_team uuid := gen_random_uuid();
  v_role uuid := gen_random_uuid();
  v_req uuid := gen_random_uuid();    v_req_a uuid := gen_random_uuid();
  v_lead uuid := gen_random_uuid();   v_lead_a uuid := gen_random_uuid();
  v_agent uuid := gen_random_uuid();  v_agent_a uuid := gen_random_uuid();
  v_agent2 uuid := gen_random_uuid(); v_agent2_a uuid := gen_random_uuid();
  v_token uuid := gen_random_uuid();
  v_forward uuid := gen_random_uuid();
  v_rule uuid := gen_random_uuid();
  v_session uuid := gen_random_uuid();
  v_builtin uuid;
begin
  insert into public.orgs (id, name) values (v_org, 'Token Call Fixture');
  insert into amux.teams (id, slug, name, oid) values (v_team, 'token-call-' || v_team::text, 'Team', v_org);
  insert into public.roles (id, org_id, name, code) values (v_role, v_org, '销售主管', 'sales_lead_fixture');

  insert into auth.users (id, email, email_confirmed_at, aud, role, instance_id)
  select u, 'token-call-' || u::text || '@amux.test', now(), 'authenticated', 'authenticated',
         '00000000-0000-0000-0000-000000000000'
  from unnest(array[v_req, v_lead, v_agent, v_agent2]) as u
  on conflict do nothing;

  insert into amux.actors (id, team_id, actor_type, display_name, user_id) values
    (v_req_a, v_team, 'member', 'Requester', v_req),
    (v_lead_a, v_team, 'member', 'Lead', v_lead),
    (v_agent_a, v_team, 'agent', 'Sales Agent', v_agent),
    (v_agent2_a, v_team, 'agent', 'Other Agent', v_agent2);
  insert into amux.members (id, status) values (v_req_a, 'active'), (v_lead_a, 'active');
  insert into amux.agents (id, owner_member_id, visibility, status) values
    (v_agent_a, v_lead_a, 'team', 'active'), (v_agent2_a, v_lead_a, 'team', 'active');
  insert into amux.org_roles_users (user_id, role_id, org_id, status) values (v_lead, v_role, v_org, 'active');

  insert into amux.approval_connections
    (id, team_id, name, base_url, secret_ciphertext, mode, signing_key_id, signing_public_key, created_by)
  values
    (v_token, v_team, 'crm', 'https://crm.example.com', 'sealed-key', 'token', 'k_0123456789abcdef',
     E'-----BEGIN PUBLIC KEY-----\nMFkw\n-----END PUBLIC KEY-----', v_lead_a);
  select id into v_builtin from amux.approval_actions where connection_id = v_token and builtin;
  insert into amux.approval_action_roles (action_id, role_id, ability) values (v_builtin, v_role, 'approve');

  insert into amux.approval_connections (id, team_id, name, base_url, auth_header, secret_ciphertext, direct_calls)
    values (v_forward, v_team, 'erp', 'https://erp.example.com', 'Authorization', 'sealed', true);
  insert into amux.approval_actions
    (id, team_id, code, name, kind, params_schema, connection_id, read_request, write_request)
  values (v_rule, v_team, 'api.orders_fixture', '订单写接口', 'api', '[]', v_forward, '{}',
          '{"method":"POST","path":"/orders"}');
  insert into amux.approval_action_roles (action_id, role_id, ability) values (v_rule, v_role, 'approve');

  insert into amux.sessions (id, team_id, created_by_actor_id, primary_agent_id, mode, title)
    values (v_session, v_team, v_req_a, v_agent_a, 'collab', 'Token call fixture');

  insert into fx values (v_org, v_team, v_role, v_req, v_req_a, v_lead, v_lead_a, v_agent_a, v_agent2_a,
                         v_token, v_builtin, v_forward, v_rule, v_session);
end $$;

-- ── The record of a token ───────────────────────────────────────────────────
select has_table('amux', 'approval_token_calls', 'approval_token_calls exists');
select hasnt_column('amux', 'approval_token_calls', 'body', 'the record has no column for the request body');
select hasnt_column('amux', 'approval_token_calls', 'token', 'the record has no column for the token');

insert into amux.approval_token_calls
  (id, team_id, connection_id, requester_user_id, requester_actor_id, agent_actor_id, session_id,
   method, path, body_sha256, reason, expires_at)
values
  ('00000000-0000-4000-8000-0000000000c1', (select team_id from fx), (select token_conn from fx),
   (select requester from fx), (select requester_actor from fx), (select agent_actor from fx),
   (select session_id from fx), 'PATCH', '/customers/C001', repeat('a', 64), '客户来电要求更换',
   now() + interval '5 minutes');
select is(
  (select array[outcome, http_status::text, reported_at::text, request_id::text, approver_user_id::text]
     from amux.approval_token_calls where id = '00000000-0000-4000-8000-0000000000c1'),
  array[null, null, null, null, null]::text[],
  'a new record has no outcome, no request and no approver');

select throws_ok(
  format($q$insert into amux.approval_token_calls
              (team_id, connection_id, requester_user_id, method, path, body_sha256, expires_at)
            values (%L, %L, %L, 'GET', '/customers', %L, now())$q$,
         (select team_id from fx), (select token_conn from fx), (select requester from fx), repeat('a', 64)),
  '23514', null, 'a token is only for a write');
select throws_ok(
  format($q$insert into amux.approval_token_calls
              (team_id, connection_id, requester_user_id, method, path, body_sha256, expires_at)
            values (%L, %L, %L, 'POST', '/orders', 'ABC', now())$q$,
         (select team_id from fx), (select token_conn from fx), (select requester from fx)),
  '23514', null, 'the digest is 64 lowercase hex characters');
select throws_ok(
  $q$update amux.approval_token_calls set outcome = 'done', reported_at = now()
      where id = '00000000-0000-4000-8000-0000000000c1'$q$,
  '23514', null, 'an outcome is one of the four known ones');
select throws_ok(
  $q$update amux.approval_token_calls set outcome = 'succeeded'
      where id = '00000000-0000-4000-8000-0000000000c1'$q$,
  '23514', null, 'an outcome comes with the time it was reported');

-- Reporting changes a record that has no outcome, and only that.
with reported as (
  update amux.approval_token_calls set outcome = 'succeeded', http_status = 200, reported_at = now()
   where id = '00000000-0000-4000-8000-0000000000c1' and outcome is null returning 1)
select is((select count(*)::int from reported), 1, 'the first report is stored');
with reported as (
  update amux.approval_token_calls set outcome = 'failed', http_status = 422, reported_at = now()
   where id = '00000000-0000-4000-8000-0000000000c1' and outcome is null returning 1)
select is((select count(*)::int from reported), 0, 'a second report finds nothing to change');

select pg_temp.as_user((select requester from fx));
select throws_ok('select count(*) from amux.approval_token_calls', '42501', null,
  'a signed-in member cannot read the records');
select pg_temp.as_admin();
select ok(
  has_table_privilege('service_role', 'amux.approval_token_calls', 'select, insert, update')
  and not has_table_privilege('anon', 'amux.approval_token_calls', 'select')
  and not has_table_privilege('authenticated', 'amux.approval_token_calls', 'insert'),
  'only the service role reaches the records');

-- ── The email a token names ─────────────────────────────────────────────────
select is(amux.approval_requester_email((select requester from fx)),
  'token-call-' || (select requester from fx)::text || '@amux.test',
  'a confirmed email is the answer');

update auth.users set email = '  Li.Wei@Example.COM ' where id = (select requester from fx);
select is(amux.approval_requester_email((select requester from fx)), 'li.wei@example.com',
  'it is trimmed and lowercased');

update auth.users set email_confirmed_at = null where id = (select requester from fx);
select is(amux.approval_requester_email((select requester from fx)), null,
  'an email nobody confirmed is no answer');
update auth.users set email_confirmed_at = now(), deleted_at = now() where id = (select requester from fx);
select is(amux.approval_requester_email((select requester from fx)), null,
  'a deleted account has none');
update auth.users set deleted_at = null, is_sso_user = true where id = (select requester from fx);
select is(amux.approval_requester_email((select requester from fx)), null,
  'an SSO account has none');
update auth.users set is_sso_user = false, email = 'wx_abc@teamclu.wecom' where id = (select requester from fx);
select is(amux.approval_requester_email((select requester from fx)), null,
  'an address the platform made up is not an email');
select is(amux.approval_requester_email(gen_random_uuid()), null, 'an unknown account has none');
select is(amux.approval_requester_email(null), null, 'no account has none');

-- A scan-to-login account linked to the same person's email account.
insert into public.users (id, auth_user_id, org_id, nickname)
values ((select requester from fx), (select requester from fx), (select org_id from fx), 'Requester'),
       ((select lead from fx), (select lead from fx), (select org_id from fx), 'Lead')
on conflict (id) do nothing;
update auth.users set email = 'chen@example.com' where id = (select lead from fx);
insert into public.email_users_links (email, user_id) values
  ('chen@example.com', (select requester from fx)),
  ('chen@example.com', (select lead from fx));
select is(amux.approval_requester_email((select requester from fx)), 'chen@example.com',
  'an account without an email uses the one linked account that has one');
update auth.users set email = 'li@example.com' where id = (select requester from fx);
select is(amux.approval_requester_email((select requester from fx)), 'li@example.com',
  'an account with its own email uses its own');
delete from public.email_users_links where user_id in ((select requester from fx), (select lead from fx));

-- ── Approving on a token connection ─────────────────────────────────────────
insert into amux.approval_requests
  (id, team_id, action_id, action_version, requester_user_id, requester_actor_id, agent_actor_id, session_id,
   params, before_values, api_request, expires_at)
values
  ('00000000-0000-4000-8000-0000000000a1', (select team_id from fx), (select token_action from fx), 1,
   (select requester from fx), (select requester_actor from fx), (select agent_actor from fx),
   (select session_id from fx), '{}', '{}',
   '{"method":"PATCH","path":"/customers/C001","body":{"phone":"139"},"bodyText":"{\"phone\":\"139\"}"}',
   now() + interval '24 hours'),
  ('00000000-0000-4000-8000-0000000000a2', (select team_id from fx), (select forward_action from fx), 1,
   (select requester from fx), (select requester_actor from fx), (select agent_actor from fx),
   (select session_id from fx), '{}', '{}', '{"method":"POST","path":"/orders","body":{}}',
   now() + interval '24 hours');

select is(amux.approval_claim_execution('00000000-0000-4000-8000-0000000000a1',
  (select requester from fx), (select requester_actor from fx), null),
  'approver_role_missing', 'someone without the connection''s approver role cannot approve');
select is(amux.approval_claim_execution('00000000-0000-4000-8000-0000000000a1',
  (select lead from fx), (select lead_actor from fx), '同意'),
  'approved', 'approving on a token connection answers approved');
select is(
  (select array[status, decided_by_user_id::text, decided_by_actor_id::text, decision_note,
                (decided_at is not null)::text, (execution_started_at is null)::text]
     from amux.approval_requests where id = '00000000-0000-4000-8000-0000000000a1'),
  array['approved', (select lead from fx)::text, (select lead_actor from fx)::text, '同意', 'true', 'true'],
  'the request is approved, names who approved, and has not started');
select ok(
  (select notify_due_at > now() + interval '1 minute' from amux.approval_requests
    where id = '00000000-0000-4000-8000-0000000000a1'),
  'the session is owed the news of the approval');
select is(amux.approval_claim_execution('00000000-0000-4000-8000-0000000000a1',
  (select lead from fx), (select lead_actor from fx), null),
  'not_pending', 'it cannot be approved twice');
select is(amux.approval_reject('00000000-0000-4000-8000-0000000000a1',
  (select lead from fx), (select lead_actor from fx), '改主意了'),
  'not_pending', 'an approved request cannot be rejected');
select ok(not amux.approval_finish('00000000-0000-4000-8000-0000000000a1', 'succeeded', '{}'),
  'an approved request that nobody took cannot be finished');

select is(amux.approval_claim_execution('00000000-0000-4000-8000-0000000000a2',
  (select lead from fx), (select lead_actor from fx), null),
  'claimed', 'approving on a forwarding connection still starts it');
select is((select status from amux.approval_requests where id = '00000000-0000-4000-8000-0000000000a2'),
  'executing', 'and that request is executing');

-- ── The agent takes it, once ────────────────────────────────────────────────
select is(amux.approval_take_for_agent('00000000-0000-4000-8000-0000000000a1', (select other_agent_actor from fx)),
  'not_found', 'another agent is told there is no such request');
select is(amux.approval_take_for_agent(gen_random_uuid(), (select agent_actor from fx)),
  'not_found', 'an unknown request is not found');
select is(amux.approval_take_for_agent('00000000-0000-4000-8000-0000000000a2', (select agent_actor from fx)),
  'not_approved', 'a request that is not waiting to be sent cannot be taken');
select is((select status from amux.approval_requests where id = '00000000-0000-4000-8000-0000000000a1'),
  'approved', 'none of that changed the request');

select is(amux.approval_take_for_agent('00000000-0000-4000-8000-0000000000a1', (select agent_actor from fx)),
  'taken', 'the agent that submitted it takes it');
select is(
  (select array[status, (execution_started_at is not null)::text]
     from amux.approval_requests where id = '00000000-0000-4000-8000-0000000000a1'),
  array['executing', 'true'], 'it is executing from then on');
select is(amux.approval_take_for_agent('00000000-0000-4000-8000-0000000000a1', (select agent_actor from fx)),
  'not_approved', 'it cannot be taken a second time');
select ok(amux.approval_finish('00000000-0000-4000-8000-0000000000a1', 'succeeded',
  '{"status":"succeeded","httpStatus":200,"reason":"ok"}'),
  'what the agent reports ends it');
select is((select status from amux.approval_requests where id = '00000000-0000-4000-8000-0000000000a1'),
  'succeeded', 'and it is succeeded');

-- ── An approval nobody used ─────────────────────────────────────────────────
insert into amux.approval_requests
  (id, team_id, action_id, action_version, requester_user_id, requester_actor_id, agent_actor_id, session_id,
   params, before_values, api_request, status, decided_by_user_id, expires_at)
values
  ('00000000-0000-4000-8000-0000000000a3', (select team_id from fx), (select token_action from fx), 1,
   (select requester from fx), (select requester_actor from fx), (select agent_actor from fx),
   (select session_id from fx), '{}', '{}', '{"method":"DELETE","path":"/customers/C002","body":null,"bodyText":""}',
   'approved', (select lead from fx), now() - interval '1 minute'),
  ('00000000-0000-4000-8000-0000000000a4', (select team_id from fx), (select token_action from fx), 1,
   (select requester from fx), (select requester_actor from fx), (select agent_actor from fx),
   (select session_id from fx), '{}', '{}', '{"method":"DELETE","path":"/customers/C003","body":null,"bodyText":""}',
   'approved', (select lead from fx), now() - interval '1 minute');

select is(amux.approval_take_for_agent('00000000-0000-4000-8000-0000000000a3', (select agent_actor from fx)),
  'expired', 'an approval past its time cannot be taken');
select is(
  (select array[status, (notify_due_at <= now())::text]
     from amux.approval_requests where id = '00000000-0000-4000-8000-0000000000a3'),
  array['expired', 'true'], 'it expires, and the session is owed that at once');

select amux.approval_settle((select team_id from fx));
select is((select status from amux.approval_requests where id = '00000000-0000-4000-8000-0000000000a4'),
  'expired', 'settling expires an approved request nobody took');

-- The sweep finds a team whose only overdue request is an approved one.
insert into amux.approval_requests
  (id, team_id, action_id, action_version, requester_user_id, requester_actor_id, agent_actor_id, session_id,
   params, before_values, api_request, status, decided_by_user_id, expires_at)
values
  ('00000000-0000-4000-8000-0000000000a5', (select team_id from fx), (select token_action from fx), 1,
   (select requester from fx), (select requester_actor from fx), (select agent_actor from fx),
   (select session_id from fx), '{}', '{}', '{"method":"DELETE","path":"/customers/C004","body":null,"bodyText":""}',
   'approved', (select lead from fx), now() - interval '1 minute');
select ok(
  '00000000-0000-4000-8000-0000000000a5' in (select id from amux.approval_take_due_notices(50)),
  'the sweep hands out the notice of an approval that expired unused');
select is((select status from amux.approval_requests where id = '00000000-0000-4000-8000-0000000000a5'),
  'expired', 'having expired it first');

-- ── Who may call ────────────────────────────────────────────────────────────
select ok(
  has_function_privilege('service_role', 'amux.approval_take_for_agent(uuid,uuid)', 'execute')
  and not has_function_privilege('anon', 'amux.approval_take_for_agent(uuid,uuid)', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_take_for_agent(uuid,uuid)', 'execute')
  and has_function_privilege('service_role', 'amux.approval_requester_email(uuid)', 'execute')
  and not has_function_privilege('anon', 'amux.approval_requester_email(uuid)', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_requester_email(uuid)', 'execute'),
  'taking a request and reading an email are for the service role only');

select * from finish();
rollback;
