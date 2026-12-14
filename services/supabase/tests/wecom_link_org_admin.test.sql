begin;
select plan(14);

insert into public.orgs(id, name) values
 ('c2c20000-0000-4000-8000-000000000001', 'Admin link org'),
 ('c2c20000-0000-4000-8000-000000000002', 'Other admin org');
insert into amux.sso_org_bindings(provider, tenant_id, org_id)
values ('wecom', 'ww-admin-link-test', 'c2c20000-0000-4000-8000-000000000001');

insert into auth.users(id, email, email_confirmed_at, aud, role, instance_id)
select id, email, now(), 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'
from (values
 ('c2c20000-0000-4000-8000-000000000011'::uuid, 'org-admin@example.test'),
 ('c2c20000-0000-4000-8000-000000000012'::uuid, 'org-owner@example.test'),
 ('c2c20000-0000-4000-8000-000000000013'::uuid, 'super-admin@example.test'),
 ('c2c20000-0000-4000-8000-000000000014'::uuid, 'foreign-admin@example.test')) v(id, email);
insert into public.users(id, auth_user_id, org_id, admin_type, email) values
 ('c2c20000-0000-4000-8000-000000000011', 'c2c20000-0000-4000-8000-000000000011',
  'c2c20000-0000-4000-8000-000000000001', 2, 'org-admin@example.test'),
 ('c2c20000-0000-4000-8000-000000000012', 'c2c20000-0000-4000-8000-000000000012',
  'c2c20000-0000-4000-8000-000000000001', 2, 'org-owner@example.test'),
 ('c2c20000-0000-4000-8000-000000000013', 'c2c20000-0000-4000-8000-000000000013',
  'c2c20000-0000-4000-8000-000000000001', 3, 'super-admin@example.test'),
 ('c2c20000-0000-4000-8000-000000000014', 'c2c20000-0000-4000-8000-000000000014',
  'c2c20000-0000-4000-8000-000000000001', 2, 'foreign-admin@example.test');

create function pg_temp.grant_role(p_user uuid, p_org uuid, p_code text)
returns void language sql as $$
  insert into amux.org_roles_users (user_id, role_id, org_id, status, store_id, is_primary)
  select p_user, r.id, p_org, 'active', null, false
  from public.roles r where r.org_id = p_org and r.code = p_code and r.is_system;
$$;
select pg_temp.grant_role('c2c20000-0000-4000-8000-000000000011', 'c2c20000-0000-4000-8000-000000000001', 'admin');
select pg_temp.grant_role('c2c20000-0000-4000-8000-000000000012', 'c2c20000-0000-4000-8000-000000000001', 'owner');
select pg_temp.grant_role('c2c20000-0000-4000-8000-000000000014', 'c2c20000-0000-4000-8000-000000000002', 'admin');

create function pg_temp.start_flow(p_subject text, p_email text, p_expected uuid)
returns uuid language sql as $$
  insert into amux.wecom_email_link_flows
    (tenant_id, subject, org_id, binding_created_at, expires_at, verified_email, proof_hash, expected_user_id)
  select tenant_id, p_subject, org_id, created_at, now() + interval '10 min', p_email, repeat('a', 64), p_expected
    from amux.sso_org_bindings where provider = 'wecom' and tenant_id = 'ww-admin-link-test'
  returning id;
$$;

select ok(amux.wecom_email_account_is_eligible('c2c20000-0000-4000-8000-000000000011',
  'c2c20000-0000-4000-8000-000000000001'), 'an org admin is eligible');
select ok(amux.wecom_email_account_is_eligible('c2c20000-0000-4000-8000-000000000012',
  'c2c20000-0000-4000-8000-000000000001'), 'an org owner is eligible (from settings only)');
select ok(amux.wecom_email_account_is_eligible('c2c20000-0000-4000-8000-000000000013',
  'c2c20000-0000-4000-8000-000000000001'), 'the tenant super admin is eligible in its own org');
select ok(not amux.wecom_email_account_is_eligible('c2c20000-0000-4000-8000-000000000014',
  'c2c20000-0000-4000-8000-000000000001'), 'an admin grant in another org still refuses linking');

select ok(not amux.wecom_account_is_org_owner('c2c20000-0000-4000-8000-000000000011',
  'c2c20000-0000-4000-8000-000000000001'), 'an admin is not an owner');
select ok(amux.wecom_account_is_org_owner('c2c20000-0000-4000-8000-000000000012',
  'c2c20000-0000-4000-8000-000000000001'), 'an owner grant marks the owner');
select ok(amux.wecom_account_is_org_owner('c2c20000-0000-4000-8000-000000000013',
  'c2c20000-0000-4000-8000-000000000001'), 'admin_type 3 marks the owner');

select is(
  (select result from amux.complete_wecom_email_link(
    pg_temp.start_flow('admin-subject', 'org-admin@example.test', 'c2c20000-0000-4000-8000-000000000011'), repeat('a', 64))),
  'linked', 'an org admin links with a verified mailbox');

create temp table owner_flow as
select pg_temp.start_flow('owner-subject', 'org-owner@example.test', 'c2c20000-0000-4000-8000-000000000012') as id;
select is(
  (select result from amux.complete_wecom_email_link((select id from owner_flow), repeat('a', 64))),
  'account_unavailable', 'an org owner cannot link from a login-page scan');
select is(amux.wecom_email_link_refusal((select id from owner_flow), repeat('a', 64)), 'owner',
  'the refusal names the owner case for the proven mailbox');
select is(amux.wecom_email_link_refusal((select id from owner_flow), repeat('b', 64)), null,
  'without the proof the refusal says nothing');

create temp table settings_flow as
with f as (
  insert into amux.wecom_email_link_flows
    (tenant_id, subject, org_id, binding_created_at, expires_at, verified_email, proof_hash, expected_user_id, initiated_by)
  select tenant_id, 'owner-settings', org_id, created_at, now() + interval '10 min', 'org-owner@example.test',
         repeat('a', 64), 'c2c20000-0000-4000-8000-000000000012', 'c2c20000-0000-4000-8000-000000000012'
    from amux.sso_org_bindings where provider = 'wecom' and tenant_id = 'ww-admin-link-test'
  returning id)
select id from f;
select is(amux.wecom_email_link_refusal((select id from settings_flow), repeat('a', 64)), null,
  'a settings-started owner flow is not refused');
select is(
  (select result from amux.complete_wecom_email_link((select id from settings_flow), repeat('a', 64))),
  'linked', 'an owner links from their own signed-in settings');

select ok(
  not has_function_privilege('authenticated', 'amux.wecom_email_link_refusal(uuid,text)', 'execute')
  and not has_function_privilege('anon', 'amux.wecom_account_is_org_owner(uuid,uuid)', 'execute')
  and has_function_privilege('service_role', 'amux.wecom_email_link_refusal(uuid,text)', 'execute'),
  'only service_role reads refusal reasons');

select * from finish();
rollback;
