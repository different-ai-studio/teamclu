-- owned_agent_avatar.test.sql
--
-- amux.update_owned_agent_avatar (20261215100000_owned_agent_avatar.sql):
-- the agent's owner, or a team owner/admin, sets or clears its avatar; a
-- plain member who does not own it and anyone off the team are refused.

begin;

select plan(13);

create or replace function pg_temp.as_user(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_user::text, 'role', 'authenticated')::text,
    true);
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;

-- current_team_role reads org roles (public.roles_users), so a team_members
-- role alone leaves everyone at the member floor. Same helper as
-- team_default_agent.test.sql.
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

-- ── Shape ────────────────────────────────────────────────────────────────────

select has_function('amux', 'update_owned_agent_avatar', array['uuid', 'text'],
                    'update_owned_agent_avatar(uuid, text) exists');
select ok(
  has_function_privilege('authenticated', 'amux.update_owned_agent_avatar(uuid, text)', 'EXECUTE')
  and not has_function_privilege('anon', 'amux.update_owned_agent_avatar(uuid, text)', 'EXECUTE'),
  'authenticated may call it, anon may not'
);

-- ── Fixture ──────────────────────────────────────────────────────────────────
-- Owner owns the agent; Member is on the same team; Outsider is on another.

insert into auth.users (id, email, aud, role, instance_id) values
  ('9a7a0000-0000-4000-8000-000000000001', 'oaa-owner@amux.test',    'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('9a7a0000-0000-4000-8000-000000000002', 'oaa-member@amux.test',   'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('9a7a0000-0000-4000-8000-000000000003', 'oaa-outsider@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('9a7a0000-0000-4000-8000-000000000004', 'oaa-admin@amux.test',    'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000')
on conflict do nothing;

insert into amux.teams (id, slug, name) values
  ('0a7a0000-0000-4000-8000-000000000001', 'oaa-team',  'OAA Team'),
  ('0a7a0000-0000-4000-8000-000000000002', 'oaa-other', 'OAA Other');

insert into amux.actors (id, team_id, actor_type, display_name, user_id, avatar_url) values
  ('1a7a0000-0000-4000-8000-000000000001', '0a7a0000-0000-4000-8000-000000000001', 'member', 'OAA Owner',    '9a7a0000-0000-4000-8000-000000000001', null),
  ('1a7a0000-0000-4000-8000-000000000002', '0a7a0000-0000-4000-8000-000000000001', 'member', 'OAA Member',   '9a7a0000-0000-4000-8000-000000000002', null),
  ('1a7a0000-0000-4000-8000-000000000003', '0a7a0000-0000-4000-8000-000000000002', 'member', 'OAA Outsider', '9a7a0000-0000-4000-8000-000000000003', null),
  ('1a7a0000-0000-4000-8000-000000000004', '0a7a0000-0000-4000-8000-000000000001', 'member', 'OAA Admin',    '9a7a0000-0000-4000-8000-000000000004', null),
  ('1a7a0000-0000-4000-8000-000000000011', '0a7a0000-0000-4000-8000-000000000001', 'agent',  'OAA Agent',    null, 'https://example.com/old.png');

insert into amux.members (id, status) values
  ('1a7a0000-0000-4000-8000-000000000001', 'active'),
  ('1a7a0000-0000-4000-8000-000000000002', 'active'),
  ('1a7a0000-0000-4000-8000-000000000003', 'active'),
  ('1a7a0000-0000-4000-8000-000000000004', 'active');

insert into amux.team_members (team_id, member_id, role) values
  ('0a7a0000-0000-4000-8000-000000000001', '1a7a0000-0000-4000-8000-000000000001', 'member'),
  ('0a7a0000-0000-4000-8000-000000000001', '1a7a0000-0000-4000-8000-000000000002', 'member'),
  ('0a7a0000-0000-4000-8000-000000000001', '1a7a0000-0000-4000-8000-000000000004', 'admin'),
  ('0a7a0000-0000-4000-8000-000000000002', '1a7a0000-0000-4000-8000-000000000003', 'owner');

-- The agent owner and Member are plain members; Admin is an org admin;
-- Outsider owns the other team.
select pg_temp.grant_org_role('0a7a0000-0000-4000-8000-000000000001', '9a7a0000-0000-4000-8000-000000000001', 'member');
select pg_temp.grant_org_role('0a7a0000-0000-4000-8000-000000000001', '9a7a0000-0000-4000-8000-000000000002', 'member');
select pg_temp.grant_org_role('0a7a0000-0000-4000-8000-000000000001', '9a7a0000-0000-4000-8000-000000000004', 'admin');
select pg_temp.grant_org_role('0a7a0000-0000-4000-8000-000000000002', '9a7a0000-0000-4000-8000-000000000003', 'owner');

insert into amux.agents (id, owner_member_id, status, visibility) values
  ('1a7a0000-0000-4000-8000-000000000011', '1a7a0000-0000-4000-8000-000000000001', 'active', 'team');

-- ── Not the owner ────────────────────────────────────────────────────────────

select pg_temp.as_user('9a7a0000-0000-4000-8000-000000000002');
select throws_ok(
  $$ select * from amux.update_owned_agent_avatar('1a7a0000-0000-4000-8000-000000000011', 'https://example.com/m.png') $$,
  '42501', 'only the agent owner or a team owner/admin can update agent avatar',
  'a plain member who does not own the agent is refused'
);

select pg_temp.as_user('9a7a0000-0000-4000-8000-000000000003');
select throws_ok(
  $$ select * from amux.update_owned_agent_avatar('1a7a0000-0000-4000-8000-000000000011', 'https://example.com/x.png') $$,
  '42501', 'only the agent owner or a team owner/admin can update agent avatar',
  'the owner of another team is refused'
);

select pg_temp.as_user('9a7a0000-0000-4000-8000-000000000001');
select throws_ok(
  $$ select * from amux.update_owned_agent_avatar('1a7a0000-0000-4000-8000-000000000001', 'https://example.com/x.png') $$,
  '42501', 'only the agent owner or a team owner/admin can update agent avatar',
  'a member actor id is not an agent and is refused'
);

-- ── Team admin ───────────────────────────────────────────────────────────────

select pg_temp.as_user('9a7a0000-0000-4000-8000-000000000004');
select is(
  (select avatar_url from amux.update_owned_agent_avatar(
     '1a7a0000-0000-4000-8000-000000000011', 'https://example.com/admin.png')),
  'https://example.com/admin.png',
  'a team admin who does not own the agent may set its avatar'
);

select throws_ok(
  $$ select * from amux.update_owned_agent_avatar('1a7a0000-0000-4000-8000-000000000001', 'https://example.com/x.png') $$,
  '42501', 'only the agent owner or a team owner/admin can update agent avatar',
  'a team admin still cannot use it on a member'
);

-- ── Owner ────────────────────────────────────────────────────────────────────

select throws_ok(
  $$ select * from amux.update_owned_agent_avatar('1a7a0000-0000-4000-8000-000000000011', 'javascript:alert(1)') $$,
  '23514', 'avatar url must be http(s)',
  'a non-http url is rejected'
);

select is(
  (select avatar_url from amux.update_owned_agent_avatar(
     '1a7a0000-0000-4000-8000-000000000011', '  https://example.com/new.png  ')),
  'https://example.com/new.png',
  'the owner sets the avatar and gets the trimmed url back'
);

select is(
  (select avatar_url from amux.update_owned_agent_avatar('1a7a0000-0000-4000-8000-000000000011', '')),
  null,
  'an empty url clears the avatar'
);

reset role;

select is(
  (select avatar_url from amux.actors where id = '1a7a0000-0000-4000-8000-000000000011'),
  null,
  'the cleared avatar is stored'
);

select is(
  (select display_name from amux.actors where id = '1a7a0000-0000-4000-8000-000000000011'),
  'OAA Agent',
  'the display name is untouched'
);

select is(
  (select avatar_url from amux.actors where id = '1a7a0000-0000-4000-8000-000000000002'),
  null,
  'no other actor row changed'
);

select * from finish();
rollback;
