-- 076_human_only_role_changes.sql
--
-- An agent that copied its inviter's owner role may read roles but not change
-- them; the person it copied from still can.
--
-- Run via:
--   cd services/supabase/tests && ./run.sh 076_human_only_role_changes.sql

begin;

select plan(17);

create or replace function pg_temp.as_user(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_user::text, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;

-- Rows a statement touched: RLS hides rows from UPDATE and DELETE silently.
create or replace function pg_temp.touched(p_sql text)
returns int language plpgsql as $$
declare n int;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return n;
end;
$$;

insert into public.orgs (id, name) values
  ('07600000-0000-4000-8000-000000000001', 'Human Only Roles');
insert into amux.teams (id, slug, name, oid) values
  ('07600000-0000-4000-8000-000000000002', 'human-only-roles', 'Human Only',
   '07600000-0000-4000-8000-000000000001');
insert into auth.users (id, email, aud, role, instance_id) values
  ('07600000-0000-4000-8000-000000000011', 'hor-owner@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('07600000-0000-4000-8000-000000000012', 'hor-agent@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('07600000-0000-4000-8000-000000000013', 'hor-removed@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('07600000-0000-4000-8000-000000000014', 'hor-member@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');
insert into amux.actors (id, team_id, actor_type, display_name, user_id) values
  ('07600000-0000-4000-8000-000000000021', '07600000-0000-4000-8000-000000000002', 'member', 'Owner', '07600000-0000-4000-8000-000000000011'),
  ('07600000-0000-4000-8000-000000000022', '07600000-0000-4000-8000-000000000002', 'agent', 'Agent', '07600000-0000-4000-8000-000000000012'),
  ('07600000-0000-4000-8000-000000000024', '07600000-0000-4000-8000-000000000002', 'member', 'Member', '07600000-0000-4000-8000-000000000014');
insert into public.roles (id, name, code, org_id, is_system, status, sort) values
  ('07600000-0000-4000-8000-000000000031', '审批人', 'hor_approver',
   '07600000-0000-4000-8000-000000000001', false, 'active', 50);

-- Owner, its agent, and an agent already removed from the team: same role.
insert into amux.org_roles_users (user_id, role_id, org_id, status)
select u.id, r.id, r.org_id, 'active'
  from public.roles r
 cross join (values
   ('07600000-0000-4000-8000-000000000011'::uuid),
   ('07600000-0000-4000-8000-000000000012'::uuid),
   ('07600000-0000-4000-8000-000000000013'::uuid)) u(id)
 where r.org_id = '07600000-0000-4000-8000-000000000001' and r.code = 'owner';

-- ── Agent ───────────────────────────────────────────────────────────────────
select pg_temp.as_user('07600000-0000-4000-8000-000000000012');

select ok(amux.is_org_role_manager('07600000-0000-4000-8000-000000000001'),
  'the agent holds the copied owner role');
select ok(not amux.caller_is_human_org_member('07600000-0000-4000-8000-000000000001'),
  'the agent is not a human member');
select ok((select count(*) > 0 from amux.org_roles_users
            where org_id = '07600000-0000-4000-8000-000000000001'),
  'the agent still reads role assignments');
select throws_ok(
  $$insert into amux.org_roles_users (user_id, role_id, org_id, status) values
    ('07600000-0000-4000-8000-000000000014', '07600000-0000-4000-8000-000000000031',
     '07600000-0000-4000-8000-000000000001', 'active')$$,
  '42501', null, 'the agent cannot grant a role');
select is(pg_temp.touched(
  $$update amux.org_roles_users set status = 'inactive'
     where user_id = '07600000-0000-4000-8000-000000000011'$$),
  0, 'the agent cannot change an assignment');
select is(pg_temp.touched(
  $$delete from amux.org_roles_users
     where user_id = '07600000-0000-4000-8000-000000000011'$$),
  0, 'the agent cannot revoke a role');
select throws_ok(
  $$insert into public.roles (name, code, org_id, is_system, status, sort) values
    ('Agent role', 'hor_agent_made', '07600000-0000-4000-8000-000000000001', false, 'active', 60)$$,
  '42501', null, 'the agent cannot create a role');
select is(pg_temp.touched(
  $$update public.roles set status = 'inactive' where id = '07600000-0000-4000-8000-000000000031'$$),
  0, 'the agent cannot change a role');
select is(pg_temp.touched(
  $$delete from public.roles where id = '07600000-0000-4000-8000-000000000031'$$),
  0, 'the agent cannot delete a role');
select throws_ok(
  $$insert into public.roles_users (user_id, role_id, org_id, status) values
    ('07600000-0000-4000-8000-000000000014', '07600000-0000-4000-8000-000000000031',
     '07600000-0000-4000-8000-000000000001', 'active')$$,
  '42501', null, 'the agent cannot grant a staff role');

-- ── Removed agent ───────────────────────────────────────────────────────────
select pg_temp.as_user('07600000-0000-4000-8000-000000000013');

select throws_ok(
  $$insert into amux.org_roles_users (user_id, role_id, org_id, status) values
    ('07600000-0000-4000-8000-000000000014', '07600000-0000-4000-8000-000000000031',
     '07600000-0000-4000-8000-000000000001', 'active')$$,
  '42501', null, 'an agent removed from the team cannot grant a role');

-- ── Plain member ────────────────────────────────────────────────────────────
select pg_temp.as_user('07600000-0000-4000-8000-000000000014');

select throws_ok(
  $$insert into amux.org_roles_users (user_id, role_id, org_id, status) values
    ('07600000-0000-4000-8000-000000000014', '07600000-0000-4000-8000-000000000031',
     '07600000-0000-4000-8000-000000000001', 'active')$$,
  '42501', null, 'being human does not replace the owner or admin role');

-- ── Human owner ─────────────────────────────────────────────────────────────
select pg_temp.as_user('07600000-0000-4000-8000-000000000011');

select lives_ok(
  $$insert into amux.org_roles_users (user_id, role_id, org_id, status) values
    ('07600000-0000-4000-8000-000000000014', '07600000-0000-4000-8000-000000000031',
     '07600000-0000-4000-8000-000000000001', 'active')$$,
  'the owner grants a role');
select is(pg_temp.touched(
  $$delete from amux.org_roles_users
     where user_id = '07600000-0000-4000-8000-000000000014'
       and role_id = '07600000-0000-4000-8000-000000000031'$$),
  1, 'the owner revokes it');
select lives_ok(
  $$insert into public.roles (name, code, org_id, is_system, status, sort) values
    ('Human role', 'hor_human_made', '07600000-0000-4000-8000-000000000001', false, 'active', 60)$$,
  'the owner creates a role');
select is(pg_temp.touched(
  $$update public.roles set name = '审批组' where id = '07600000-0000-4000-8000-000000000031'$$),
  1, 'the owner renames a role');
select is(pg_temp.touched(
  $$delete from public.roles where id = '07600000-0000-4000-8000-000000000031'$$),
  1, 'the owner deletes a role');

select * from finish();
rollback;
