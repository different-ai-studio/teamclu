begin;

select plan(5);

insert into public.orgs (id, name) values
  ('25630000-0000-4000-8000-000000000001', 'App login source'),
  ('25630000-0000-4000-8000-000000000002', 'App login target');

insert into auth.users (id, email, aud, role, instance_id) values
  ('25630000-0000-4000-8000-000000000011', '25630000-0000-4000-8000-000000000011@teamclu.email',
   'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('25630000-0000-4000-8000-000000000012', '25630000-0000-4000-8000-000000000012@teamclu.email',
   'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');

insert into public.users (id, auth_user_id, org_id, mobile, admin_type) values
  ('25630000-0000-4000-8000-000000000011', '25630000-0000-4000-8000-000000000011',
   '25630000-0000-4000-8000-000000000001', '', 2),
  ('25630000-0000-4000-8000-000000000012', '25630000-0000-4000-8000-000000000012',
   '25630000-0000-4000-8000-000000000002', '', 2);

insert into public.email_users_links (email, user_id, org_id) values
  ('app-login-links@example.test', '25630000-0000-4000-8000-000000000011', '25630000-0000-4000-8000-000000000001'),
  ('app-login-links@example.test', '25630000-0000-4000-8000-000000000012', '25630000-0000-4000-8000-000000000002');

-- Check the explicit grants even on stacks with broader service_role defaults.
select is(
  (select array_agg(a.attname::text order by a.attname)
   from pg_attribute a cross join lateral aclexplode(a.attacl) acl
   where a.attrelid = 'public.email_users_links'::regclass
     and acl.grantee = 'service_role'::regrole and acl.privilege_type = 'SELECT'),
  array['email', 'user_id'],
  'only the two lookup columns have explicit service_role SELECT grants');

set local role service_role;

select results_eq(
  $$ select email from public.email_users_links
     where user_id in ('25630000-0000-4000-8000-000000000011') $$,
  $$ values ('app-login-links@example.test'::text) $$,
  'a synthetic source account can recover its linked email');

select results_eq(
  $$ select user_id from public.email_users_links
     where email in ('app-login-links@example.test') order by user_id $$,
  $$ values ('25630000-0000-4000-8000-000000000011'::uuid),
            ('25630000-0000-4000-8000-000000000012'::uuid) $$,
  'the linked email returns the source and target identity rows');

reset role;

select ok(not has_any_column_privilege('anon', 'public.email_users_links', 'SELECT'),
  'anon has no effective table or column SELECT');
select ok(not has_any_column_privilege('authenticated', 'public.email_users_links', 'SELECT'),
  'authenticated has no effective table or column SELECT');

select * from finish();
rollback;
