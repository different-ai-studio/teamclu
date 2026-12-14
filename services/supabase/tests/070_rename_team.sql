-- Owner and admin can rename a team. A plain member, and a user with no
-- actor on the team, cannot. rename_team used to join amux.members.user_id,
-- which no longer exists (42703 on every call).
begin;

select plan(7);

create or replace function pg_temp.as_user(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
                     json_build_object('sub', p_user::text, 'role', 'authenticated')::text,
                     true);
  perform set_config('role', 'authenticated', true);
end;
$$;

-- current_team_role reads amux.org_roles_users. A fixture that only sets
-- team_members.role leaves every actor at the member floor.
create or replace function pg_temp.grant_org_role(p_team uuid, p_user uuid, p_code text)
returns void language plpgsql as $$
declare
  v_org  uuid;
  v_role uuid;
begin
  select oid into v_org from amux.teams where id = p_team;
  if v_org is null then
    insert into public.orgs (name) values ('fixture ' || left(p_team::text, 8))
    returning id into v_org;
    update amux.teams set oid = v_org where id = p_team;
  end if;
  select id into v_role from public.roles
   where org_id = v_org and code = p_code and is_system limit 1;
  if v_role is null then
    raise exception 'fixture: no system role % for org %', p_code, v_org;
  end if;
  insert into amux.org_roles_users (user_id, role_id, org_id, status, store_id, is_primary)
  values (p_user, v_role, v_org, 'active', null, false)
  on conflict do nothing;
end;
$$;

insert into auth.users (id, email, aud, role, instance_id, is_anonymous) values
  ('00000000-0000-0000-0070-0000000000a1', 'rename-owner@amux.test',    'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000', false),
  ('00000000-0000-0000-0070-0000000000a2', 'rename-admin@amux.test',    'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000', false),
  ('00000000-0000-0000-0070-0000000000a3', 'rename-member@amux.test',   'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000', false),
  ('00000000-0000-0000-0070-0000000000a4', 'rename-outsider@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000', false);

insert into amux.teams (id, slug, name) values
  ('00000000-0000-0000-0070-00000000000a', 'rename-team-authz', 'Before');

insert into amux.actors (id, team_id, actor_type, display_name, user_id) values
  ('00000000-0000-0000-0070-0000000001a1', '00000000-0000-0000-0070-00000000000a', 'member', 'Owner',  '00000000-0000-0000-0070-0000000000a1'),
  ('00000000-0000-0000-0070-0000000001a2', '00000000-0000-0000-0070-00000000000a', 'member', 'Admin',  '00000000-0000-0000-0070-0000000000a2'),
  ('00000000-0000-0000-0070-0000000001a3', '00000000-0000-0000-0070-00000000000a', 'member', 'Member', '00000000-0000-0000-0070-0000000000a3');

insert into amux.members (id, status) values
  ('00000000-0000-0000-0070-0000000001a1', 'active'),
  ('00000000-0000-0000-0070-0000000001a2', 'active'),
  ('00000000-0000-0000-0070-0000000001a3', 'active');

insert into amux.team_members (team_id, member_id, role) values
  ('00000000-0000-0000-0070-00000000000a', '00000000-0000-0000-0070-0000000001a1', 'owner'),
  ('00000000-0000-0000-0070-00000000000a', '00000000-0000-0000-0070-0000000001a2', 'admin'),
  ('00000000-0000-0000-0070-00000000000a', '00000000-0000-0000-0070-0000000001a3', 'member');

select pg_temp.grant_org_role('00000000-0000-0000-0070-00000000000a', '00000000-0000-0000-0070-0000000000a1', 'owner');
select pg_temp.grant_org_role('00000000-0000-0000-0070-00000000000a', '00000000-0000-0000-0070-0000000000a2', 'admin');
select pg_temp.grant_org_role('00000000-0000-0000-0070-00000000000a', '00000000-0000-0000-0070-0000000000a3', 'member');

select ok(
  position('user_id' in pg_get_functiondef('amux.rename_team(uuid,text)'::regprocedure)) = 0,
  'rename_team does not read members.user_id'
);

select pg_temp.as_user('00000000-0000-0000-0070-0000000000a3');

select throws_ok(
  $$ select * from amux.rename_team('00000000-0000-0000-0070-00000000000a', 'Hijacked') $$,
  '42501',
  null,
  'a plain member cannot rename the team'
);

select is(
  (select name from amux.teams where id = '00000000-0000-0000-0070-00000000000a'),
  'Before',
  'a denied rename leaves the stored name alone'
);

select pg_temp.as_user('00000000-0000-0000-0070-0000000000a4');

select throws_ok(
  $$ select * from amux.rename_team('00000000-0000-0000-0070-00000000000a', 'Hijacked') $$,
  '42501',
  null,
  'a user with no actor on the team cannot rename it'
);

select pg_temp.as_user('00000000-0000-0000-0070-0000000000a1');

select is(
  (select team_name from amux.rename_team('00000000-0000-0000-0070-00000000000a', 'Renamed by owner')),
  'Renamed by owner',
  'an owner rename returns the new name'
);

select is(
  (select name from amux.teams where id = '00000000-0000-0000-0070-00000000000a'),
  'Renamed by owner',
  'an owner rename is stored'
);

select pg_temp.as_user('00000000-0000-0000-0070-0000000000a2');

select is(
  (select team_name from amux.rename_team('00000000-0000-0000-0070-00000000000a', 'Renamed by admin')),
  'Renamed by admin',
  'an admin can rename the team'
);

select * from finish();
rollback;
