-- 075_approval_api_rules.sql
--
-- Approval API rules: docs/specs/2026-12-26-approval-api-rules-design.md
--
-- Run via:
--   cd services/supabase/tests && ./run.sh 075_approval_api_rules.sql

begin;

select plan(9);

create temporary table fx (team_id uuid, member uuid, former uuid, conn uuid, rule uuid, change uuid) on commit drop;

do $$
declare
  v_org uuid := gen_random_uuid();
  v_team uuid := gen_random_uuid();
  v_member uuid := gen_random_uuid(); v_member_a uuid := gen_random_uuid();
  v_former uuid := gen_random_uuid(); v_former_a uuid := gen_random_uuid();
  v_conn uuid := gen_random_uuid();
  v_rule uuid := gen_random_uuid();
  v_change uuid := gen_random_uuid();
begin
  insert into public.orgs (id, name) values (v_org, 'API Rule Fixture');
  insert into amux.teams (id, slug, name, oid) values (v_team, 'api-rule-' || v_team::text, 'Team', v_org);
  insert into auth.users (id, email, aud, role, instance_id)
  select u, 'api-rule-' || u::text || '@amux.test', 'authenticated', 'authenticated',
         '00000000-0000-0000-0000-000000000000'
  from unnest(array[v_member, v_former]) as u
  on conflict do nothing;
  insert into amux.actors (id, team_id, actor_type, display_name, user_id) values
    (v_member_a, v_team, 'member', 'Member', v_member),
    (v_former_a, v_team, 'member', 'Former', v_former);
  insert into amux.members (id, status) values (v_member_a, 'active'), (v_former_a, 'disabled');
  insert into amux.approval_connections (id, team_id, name, base_url, secret_ciphertext)
    values (v_conn, v_team, 'crm', 'https://crm.example.com', 'sealed');
  insert into amux.approval_actions
    (id, team_id, code, name, kind, params_schema, connection_id, read_request, write_request)
  values
    (v_rule, v_team, 'api.rule_1', '客户写接口', 'api', '[]', v_conn, '{}', '{"method":"PATCH","path":"/customers/*"}');
  insert into amux.approval_actions
    (id, team_id, code, name, params_schema, connection_id, read_request, write_request)
  values
    (v_change, v_team, 'customer.update_phone', '修改手机号', '[]', v_conn, '{}', '{}');
  insert into fx values (v_team, v_member, v_former, v_conn, v_rule, v_change);
end $$;

select is((select direct_calls from amux.approval_connections where id = (select conn from fx)),
  false, 'a connection does not allow direct calls until an admin turns it on');
select is((select kind from amux.approval_actions where id = (select change from fx)),
  'change', 'an existing action stays field-level');
select throws_ok(
  format($q$update amux.approval_actions set kind = 'other' where id = %L$q$, (select rule from fx)),
  '23514', null, 'an unknown kind is rejected');

select is(amux.approval_member_reason((select team_id from fx), (select member from fx), (select rule from fx), 'submit'),
  null, 'any active member may submit a call a rule catches');
select is(amux.approval_member_reason((select team_id from fx), (select member from fx), (select rule from fx), 'approve'),
  'role_missing', 'approving a rule still needs its role');
select is(amux.approval_member_reason((select team_id from fx), (select member from fx), (select change from fx), 'submit'),
  'role_missing', 'a field-level action still needs the submit role');
select is(amux.approval_member_reason((select team_id from fx), (select former from fx), (select rule from fx), 'submit'),
  'not_team_member', 'an inactive member may not submit');

update amux.approval_actions set status = 'inactive' where id = (select rule from fx);
select is(amux.approval_member_reason((select team_id from fx), (select member from fx), (select rule from fx), 'submit'),
  'action_unavailable', 'a disabled rule takes no requests');

select ok(
  not has_function_privilege('authenticated', 'amux.approval_member_reason(uuid,uuid,uuid,text)', 'execute')
  and has_function_privilege('service_role', 'amux.approval_member_reason(uuid,uuid,uuid,text)', 'execute'),
  'approval_member_reason stays service-role only');

select * from finish();
rollback;
