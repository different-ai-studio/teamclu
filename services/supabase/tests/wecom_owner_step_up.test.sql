begin;
select plan(11);

insert into public.orgs(id, name) values ('d3d30000-0000-4000-8000-000000000001', 'Step-up org');
insert into amux.sso_org_bindings(provider, tenant_id, org_id)
values ('wecom', 'ww-step-up-test', 'd3d30000-0000-4000-8000-000000000001');
insert into auth.users(id, email, email_confirmed_at, aud, role, instance_id) values
 ('d3d30000-0000-4000-8000-000000000011', 'owner-step@example.test', now(), 'authenticated', 'authenticated',
  '00000000-0000-0000-0000-000000000000');
insert into public.users(id, auth_user_id, org_id, admin_type, email) values
 ('d3d30000-0000-4000-8000-000000000011', 'd3d30000-0000-4000-8000-000000000011',
  'd3d30000-0000-4000-8000-000000000001', 3, 'owner-step@example.test');
insert into amux.sso_identities(provider, tenant_id, subject, org_id, user_id, verified_email_linked_at)
values ('wecom', 'ww-step-up-test', 'owner-subject', 'd3d30000-0000-4000-8000-000000000001',
  'd3d30000-0000-4000-8000-000000000011', '2026-12-14T10:00:00Z');
insert into auth.sessions(id, user_id) values
 ('d3d30000-0000-4000-8000-0000000000a1', 'd3d30000-0000-4000-8000-000000000011'),
 ('d3d30000-0000-4000-8000-0000000000a2', 'd3d30000-0000-4000-8000-000000000011');
-- a1 was minted by WeCom sign-in; a2 by email sign-in.
insert into amux.wecom_account_sessions(session_id, user_id, linked_at)
values ('d3d30000-0000-4000-8000-0000000000a1', 'd3d30000-0000-4000-8000-000000000011', '2026-12-14T10:00:00Z');

select ok(amux.wecom_session_needs_step_up('d3d30000-0000-4000-8000-0000000000a1'),
  'a WeCom session starts without a step-up');
select ok(not amux.wecom_session_needs_step_up('d3d30000-0000-4000-8000-0000000000a2'),
  'an email session never needs a step-up');

create function pg_temp.as_session(p_session uuid) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object(
    'sub', 'd3d30000-0000-4000-8000-000000000011', 'session_id', p_session, 'role', 'authenticated')::text, true);
$$;
create temp table role_ids as
select code, id from public.roles
 where org_id = 'd3d30000-0000-4000-8000-000000000001' and is_system and code in ('admin', 'member');
grant select on role_ids to authenticated;

select pg_temp.as_session('d3d30000-0000-4000-8000-0000000000a1');
select ok(amux.privileged_role_change_needs_step_up((select id from role_ids where code = 'admin')),
  'granting admin from a WeCom session needs a step-up');
select ok(not amux.privileged_role_change_needs_step_up((select id from role_ids where code = 'member')),
  'member grants are not gated');
set local role authenticated;
select throws_ok(
  $$insert into amux.org_roles_users (user_id, role_id, org_id, status, store_id, is_primary)
    values ('d3d30000-0000-4000-8000-000000000011', (select id from role_ids where code = 'admin'),
            'd3d30000-0000-4000-8000-000000000001', 'active', null, false)$$,
  '42501', 'step_up_required', 'a direct admin grant from a WeCom session is refused');
reset role;

select pg_temp.as_session('d3d30000-0000-4000-8000-0000000000a2');
select ok(not amux.privileged_role_change_needs_step_up((select id from role_ids where code = 'admin')),
  'the same grant from an email session is not gated');

create temp table step_flow as
select amux.open_wecom_step_up_flow('d3d30000-0000-4000-8000-000000000011',
  'd3d30000-0000-4000-8000-0000000000a1', now() + interval '10 min') as id;
select ok((select id is not null from step_flow), 'a step-up flow opens for the caller''s own WeCom session');
select is(amux.open_wecom_step_up_flow('d3d30000-0000-4000-8000-000000000011',
  'd3d30000-0000-4000-8000-0000000000a2', now() + interval '10 min'), null,
  'no step-up flow for a session WeCom did not mint');

update amux.wecom_email_link_flows set verified_email = 'owner-step@example.test', proof_hash = repeat('c', 64)
 where id = (select id from step_flow);
select ok(not amux.complete_wecom_step_up('d3d30000-0000-4000-8000-000000000011',
  (select id from step_flow), repeat('d', 64)), 'a wrong proof does not step up');
select ok(amux.complete_wecom_step_up('d3d30000-0000-4000-8000-000000000011',
  (select id from step_flow), repeat('c', 64)), 'a verified mailbox steps the session up');
select ok(not amux.wecom_session_needs_step_up('d3d30000-0000-4000-8000-0000000000a1'),
  'the stepped-up WeCom session may change privileged roles for a while');

select * from finish();
rollback;
