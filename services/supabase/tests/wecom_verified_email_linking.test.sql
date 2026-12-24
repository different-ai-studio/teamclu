begin;
select plan(24);

insert into public.orgs(id, name) values
 ('b1b10000-0000-4000-8000-000000000001', 'Email link test'),
 ('b1b10000-0000-4000-8000-000000000002', 'Other org');
insert into amux.sso_org_bindings(provider, tenant_id, org_id)
values ('wecom', 'ww-email-link-test', 'b1b10000-0000-4000-8000-000000000001');

insert into auth.users(id, email, email_confirmed_at, aud, role, instance_id) values
 ('b1b10000-0000-4000-8000-000000000011', 'member@example.test', now(), 'authenticated', 'authenticated',
  '00000000-0000-0000-0000-000000000000'),
 ('b1b10000-0000-4000-8000-000000000012', 'admin@example.test', now(), 'authenticated', 'authenticated',
  '00000000-0000-0000-0000-000000000000'),
 ('b1b10000-0000-4000-8000-000000000013', 'other@example.test', now(), 'authenticated', 'authenticated',
  '00000000-0000-0000-0000-000000000000');
insert into public.users(id, auth_user_id, org_id, admin_type, email) values
 ('b1b10000-0000-4000-8000-000000000011', 'b1b10000-0000-4000-8000-000000000011',
  'b1b10000-0000-4000-8000-000000000001', 2, 'member@example.test'),
 ('b1b10000-0000-4000-8000-000000000012', 'b1b10000-0000-4000-8000-000000000012',
  'b1b10000-0000-4000-8000-000000000001', 3, 'admin@example.test'),
 ('b1b10000-0000-4000-8000-000000000013', 'b1b10000-0000-4000-8000-000000000013',
  'b1b10000-0000-4000-8000-000000000002', 2, 'other@example.test');

create function pg_temp.start_flow(p_subject text, p_email text, p_expected uuid default null)
returns uuid language sql as $$
  insert into amux.wecom_email_link_flows
    (tenant_id, subject, org_id, binding_created_at, expires_at, verified_email, proof_hash, expected_user_id)
  select tenant_id, p_subject, org_id, created_at, now() + interval '10 min', p_email,
         case when p_email is not null then repeat('a', 64) end, p_expected
    from amux.sso_org_bindings where provider = 'wecom' and tenant_id = 'ww-email-link-test'
  returning id;
$$;

select is(
  (select result from amux.complete_wecom_email_link(pg_temp.start_flow('no-proof', null), repeat('a', 64))),
  'invalid_proof', 'no proof cannot create a user');
select is(
  (select count(*) from amux.sso_identities where tenant_id = 'ww-email-link-test'),
  0::bigint, 'no proof leaves no mappings');

create temp table first_flow as
select pg_temp.start_flow('first-login', 'first@example.test') as id;
select is(
  (select result from amux.complete_wecom_email_link((select id from first_flow), repeat('a', 64))),
  'created', 'verified unique email creates a new ordinary account');
select is(
  (select count(*)
     from auth.users u join auth.identities identity on identity.user_id = u.id
     join amux.sso_identities i on i.user_id = u.id
    where u.email = 'first@example.test' and identity.provider = 'email'
      and i.tenant_id = 'ww-email-link-test' and i.subject = 'first-login'),
  1::bigint, 'one canonical Auth email account and email login identity are linked');
select is(
  (select result from amux.complete_wecom_email_link((select id from first_flow), repeat('a', 64))),
  'resolved', 'retry of the same proof is idempotent');
select is(
  (select result from amux.complete_wecom_email_link((select id from first_flow), repeat('b', 64))),
  'invalid_proof', 'a wrong proof cannot read a completed result');

select is(
  (select result from amux.complete_wecom_email_link(
    pg_temp.start_flow('existing-member', 'member@example.test', 'b1b10000-0000-4000-8000-000000000011'), repeat('a', 64))),
  'linked', 'explicitly confirmed ordinary member is linked');
select is(
  (select admin_type from public.users where id = 'b1b10000-0000-4000-8000-000000000011'),
  2::smallint, 'the existing membership grade is retained');
select is(
  (select result from amux.complete_wecom_email_link(
    pg_temp.start_flow('second-member-subject', 'member@example.test', 'b1b10000-0000-4000-8000-000000000011'), repeat('a', 64))),
  'account_already_linked', 'another subject cannot claim the linked account');

insert into amux.sso_org_bindings(provider, tenant_id, org_id)
values ('wecom', 'ww-other-link-tenant', 'b1b10000-0000-4000-8000-000000000001');
create temp table other_tenant_flow as
with start_flow as (
  insert into amux.wecom_email_link_flows
    (tenant_id, subject, org_id, binding_created_at, expires_at, verified_email, proof_hash, expected_user_id)
  select tenant_id, 'other-tenant-subject', org_id, created_at, now() + interval '10 min',
         'member@example.test', repeat('a', 64), 'b1b10000-0000-4000-8000-000000000011'
  from amux.sso_org_bindings where provider = 'wecom' and tenant_id = 'ww-other-link-tenant'
  returning id
)
select id from start_flow;
select is(
  (select result from amux.complete_wecom_email_link((select id from other_tenant_flow), repeat('a', 64))),
  'account_already_linked', 'a second WeCom tenant cannot bind an account with an existing link');

create temp table desktop_flows(id uuid);
with start_flow as (
  insert into amux.wecom_email_link_flows
    (tenant_id, subject, org_id, binding_created_at, expires_at, verified_email, proof_hash, initiated_by)
  select tenant_id, 'desktop-mismatch', org_id, created_at, now() + interval '10 min',
         address, repeat('a', 64), 'b1b10000-0000-4000-8000-000000000011'
  from amux.sso_org_bindings cross join (values ('other@example.test'), ('unused@example.test')) emails(address)
  where provider = 'wecom' and tenant_id = 'ww-email-link-test'
  returning id
)
insert into desktop_flows select id from start_flow;
select results_eq(
  $$select result from desktop_flows d cross join lateral amux.complete_wecom_email_link(d.id, repeat('a', 64))$$,
  $$values ('account_changed'::text), ('account_changed'::text)$$,
  'authenticated settings cannot switch accounts or register a different address');
select is((select count(*) from auth.users where email = 'unused@example.test'), 0::bigint,
  'settings verification did not create an alternate account');
select is(
  (select result from amux.complete_wecom_email_link(
    pg_temp.start_flow('privileged', 'admin@example.test', 'b1b10000-0000-4000-8000-000000000012'), repeat('a', 64))),
  'account_unavailable', 'privileged accounts cannot be linked');
select is(
  (select result from amux.complete_wecom_email_link(pg_temp.start_flow('outside-org', 'other@example.test'), repeat('a', 64))),
  'account_unavailable', 'out-of-org email cannot create a second canonical account');

insert into public.email_users_links (email, user_id, org_id) values
 ('alias@example.test', 'b1b10000-0000-4000-8000-000000000011', 'b1b10000-0000-4000-8000-000000000001');
select is(
  (select result from amux.complete_wecom_email_link(pg_temp.start_flow('alias', 'alias@example.test'), repeat('a', 64))),
  'account_unavailable', 'a mailbox alias alone does not prove access to a legacy account');
select is(
  (select count(*) from auth.users where email = 'alias@example.test'),
  0::bigint, 'an unresolved alias does not create an alternate account');

insert into public.email_users_links (email, user_id, org_id) values
 ('member@example.test', 'b1b10000-0000-4000-8000-000000000013', 'b1b10000-0000-4000-8000-000000000002');
select is(
  (select result from amux.complete_wecom_email_link(
    pg_temp.start_flow('existing-member', 'member@example.test', 'b1b10000-0000-4000-8000-000000000011'), repeat('a', 64))),
  'identity_conflict', 'adding an alias in another organization prevents resuming a linked account');
delete from public.email_users_links where user_id = 'b1b10000-0000-4000-8000-000000000013';

update auth.users set is_sso_user = true where id = 'b1b10000-0000-4000-8000-000000000011';
select ok(not amux.wecom_email_account_is_eligible('b1b10000-0000-4000-8000-000000000011',
  'b1b10000-0000-4000-8000-000000000001'), 'email OTP does not override an existing GoTrue SSO login policy');
update auth.users set is_sso_user = false where id = 'b1b10000-0000-4000-8000-000000000011';
update auth.users set raw_app_meta_data = jsonb_build_object('org_id', 'b1b10000-0000-4000-8000-000000000002')
where id = 'b1b10000-0000-4000-8000-000000000011';
select ok(not amux.wecom_email_account_is_eligible('b1b10000-0000-4000-8000-000000000011',
  'b1b10000-0000-4000-8000-000000000001'), 'the selected account cannot carry another org in the Auth metadata');
update auth.users set raw_app_meta_data = '{}' where id = 'b1b10000-0000-4000-8000-000000000011';

update auth.users set banned_until = now() + interval '1 day'
where id = 'b1b10000-0000-4000-8000-000000000011';
select is(
  (select result from amux.complete_wecom_email_link(
    pg_temp.start_flow('existing-member', 'member@example.test', 'b1b10000-0000-4000-8000-000000000011'), repeat('a', 64))),
  'identity_conflict', 'a later ban prevents resuming a previously linked account');
update auth.users set banned_until = null where id = 'b1b10000-0000-4000-8000-000000000011';

create temp table expired_flow as
select pg_temp.start_flow('expired-proof', 'expired@example.test') as id;
update amux.wecom_email_link_flows set created_at = now() - interval '20 min',
  expires_at = now() - interval '1 min' where id = (select id from expired_flow);
select is(
  (select result from amux.complete_wecom_email_link((select id from expired_flow), repeat('a', 64))),
  'invalid_proof', 'expired mailbox proof cannot start an account');

create temp table stale_flow as
select pg_temp.start_flow('stale-binding', 'stale@example.test') as id;
update amux.sso_org_bindings set org_id = 'b1b10000-0000-4000-8000-000000000002'
where provider = 'wecom' and tenant_id = 'ww-email-link-test';
select is(
  (select result from amux.complete_wecom_email_link((select id from stale_flow), repeat('a', 64))),
  'binding_changed', 'a tenant rebind invalidates its prior verification');
select ok(
  not has_function_privilege('authenticated', 'amux.complete_wecom_email_link(uuid,text)', 'execute')
  and not has_function_privilege('anon', 'amux.complete_wecom_email_link(uuid,text)', 'execute')
  and has_function_privilege('service_role', 'amux.complete_wecom_email_link(uuid,text)', 'execute'),
  'only service_role can complete email linking');
select ok(
  not has_table_privilege('authenticated', 'amux.wecom_email_link_flows', 'select')
  and not has_table_privilege('anon', 'amux.wecom_email_link_flows', 'insert'),
  'clients cannot read or write verification state');

select * from finish();
rollback;
