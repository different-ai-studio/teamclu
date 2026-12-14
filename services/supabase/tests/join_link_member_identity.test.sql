-- Self-service joins give a row-less account its identity in the team's org
-- (20261214230000_join_link_member_identity.sql).
begin;
select plan(11);

create or replace function pg_temp.as_user(p_user uuid, p_org uuid default null)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_user::text, 'role', 'authenticated',
      'app_metadata', case when p_org is null then '{}'::json else json_build_object('org_id', p_org) end)::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;

insert into auth.users (id, email, email_confirmed_at, aud, role, instance_id) values
  ('a3820001-0000-4000-8000-000000000001', 'jlmi-owner@amux.test', now(), 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('a3820001-0000-4000-8000-000000000002', 'jlmi-fresh@amux.test', now(), 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('a3820001-0000-4000-8000-000000000003', 'jlmi-elsewhere@amux.test', now(), 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('a3820001-0000-4000-8000-000000000004', 'jlmi-earlier@amux.test', now(), 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('a3820001-0000-4000-8000-000000000005', 'jlmi-public@amux.test', now(), 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000')
on conflict do nothing;

select pg_temp.as_user('a3820001-0000-4000-8000-000000000001');
select * from amux.create_team('JLMI Team', p_oid => null);
reset role;

create temp table ctx (team_id uuid, org_id uuid, other_org uuid);
insert into ctx (team_id) select id from amux.teams where slug = 'jlmi-team';
insert into public.orgs (name) values ('jlmi org') returning id \gset
update ctx set org_id = :'id';
insert into public.orgs (name) values ('jlmi other org') returning id \gset
update ctx set other_org = :'id';
update amux.teams set oid = (select org_id from ctx), visibility = 'public' where id = (select team_id from ctx);
grant select on ctx to anon, authenticated;

insert into amux.org_roles_users (user_id, role_id, org_id, status, store_id, is_primary)
select 'a3820001-0000-4000-8000-000000000001', r.id, r.org_id, 'active', null, false
  from public.roles r where r.org_id = (select org_id from ctx) and r.code = 'owner' and r.is_system;

-- Already staff of another org: has a row that must not move or multiply.
insert into public.users (id, auth_user_id, org_id, mobile, admin_type, email)
values ('a3820001-0000-4000-8000-000000000003', 'a3820001-0000-4000-8000-000000000003',
        (select other_org from ctx), '', 2, 'jlmi-elsewhere@amux.test');

select pg_temp.as_user('a3820001-0000-4000-8000-000000000001');
create temp table link as
  select * from amux.put_team_join_link((select team_id from ctx), '7d', null, false, null);
grant select on link to anon, authenticated;

-- 1. A fresh account joining by link becomes staff of the team's org.
select pg_temp.as_user('a3820001-0000-4000-8000-000000000002');
select * from amux.join_team_by_link((select token from link));
reset role;
select results_eq(
  $$ select org_id, admin_type::int, email from public.users where id = 'a3820001-0000-4000-8000-000000000002' $$,
  $$ select (select org_id from ctx), 2, 'jlmi-fresh@amux.test'::text $$,
  'link join gives a row-less account its identity in the team org');
select ok(
  exists (select 1 from public.email_users_links where user_id = 'a3820001-0000-4000-8000-000000000002'),
  'its email is linked to the identity');
select is(
  (select count(*)::int from auth.users where email like '%@teamclu.email'),
  0, 'no second account is minted for a row-less account');

-- 2. An account that already has a row elsewhere is left as it is.
select pg_temp.as_user('a3820001-0000-4000-8000-000000000003');
select * from amux.join_team_by_link((select token from link));
reset role;
select results_eq(
  $$ select org_id from public.users where coalesce(auth_user_id, id) = 'a3820001-0000-4000-8000-000000000003' $$,
  $$ select other_org from ctx $$,
  'an account with a row elsewhere keeps exactly that row');
select is(
  (select count(*)::int from auth.users where email like '%@teamclu.email'),
  0, 'and no second account is minted for it');
select ok(
  exists (select 1 from amux.actors where user_id = 'a3820001-0000-4000-8000-000000000003'
            and team_id = (select team_id from ctx)),
  'it still joins the team');

-- 3. A member who joined before the fix is repaired by opening the link again.
insert into amux.actors (id, team_id, actor_type, user_id, display_name)
values ('a3820001-0000-4000-8000-0000000000a4', (select team_id from ctx), 'member',
        'a3820001-0000-4000-8000-000000000004', 'earlier');
insert into amux.members (id, status) values ('a3820001-0000-4000-8000-0000000000a4', 'active');
insert into amux.team_members (team_id, member_id, role)
values ((select team_id from ctx), 'a3820001-0000-4000-8000-0000000000a4', 'member');
select pg_temp.as_user('a3820001-0000-4000-8000-000000000004');
create temp table again as select * from amux.join_team_by_link((select token from link));
reset role;
select ok((select already_member from again), 'the earlier joiner is already a member');
select results_eq(
  $$ select org_id, admin_type::int from public.users where id = 'a3820001-0000-4000-8000-000000000004' $$,
  $$ select (select org_id from ctx), 2 $$,
  'and opening the link again gives them their identity');

-- 4. Self-joining a public team of the caller's org does the same.
select pg_temp.as_user('a3820001-0000-4000-8000-000000000005', (select org_id from ctx));
select * from amux.join_public_team((select team_id from ctx));
reset role;
select results_eq(
  $$ select org_id, admin_type::int from public.users where id = 'a3820001-0000-4000-8000-000000000005' $$,
  $$ select (select org_id from ctx), 2 $$,
  'public team join gives a row-less account its identity');

-- 5. The helper is not callable by clients.
select ok(
  not has_function_privilege('authenticated', 'amux.ensure_joiner_identity(uuid, uuid)', 'execute'),
  'authenticated cannot call ensure_joiner_identity');
select ok(
  not has_function_privilege('anon', 'amux.ensure_joiner_identity(uuid, uuid)', 'execute'),
  'anon cannot call ensure_joiner_identity');

select * from finish();
rollback;
