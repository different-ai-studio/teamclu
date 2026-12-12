begin;

select plan(8);

-- Model a SECURITY DEFINER owner that can update profiles and read the view's
-- base tables but has no EXECUTE privilege on the contact helper.
create role test_actor_profile_owner nologin bypassrls;
grant usage on schema amux, auth to test_actor_profile_owner;
grant execute on function auth.uid() to test_actor_profile_owner;
grant select on amux.actors, amux.members, amux.team_members, amux.agents,
  amux.actor_directory to test_actor_profile_owner;
grant update on amux.actors to test_actor_profile_owner;
alter function amux.update_current_actor_profile(uuid, text, text)
  owner to test_actor_profile_owner;

select ok(
  not has_function_privilege(
    'test_actor_profile_owner', 'amux.actor_user_contact(uuid)', 'EXECUTE'
  ),
  'profile RPC owner cannot execute the contact helper'
);

insert into auth.users (id, email) values
  ('98000000-0000-0000-0000-000000000001', 'profile-self@example.com'),
  ('98000000-0000-0000-0000-000000000002', 'profile-teammate@example.com'),
  ('98000000-0000-0000-0000-000000000003', 'profile-outsider@example.com');

insert into amux.teams (id, slug, name) values
  ('98100000-0000-0000-0000-000000000001', 'profile-test-home', 'Profile Test Home'),
  ('98100000-0000-0000-0000-000000000002', 'profile-test-other', 'Profile Test Other');

insert into amux.actors (id, team_id, actor_type, display_name, user_id) values
  ('98200000-0000-0000-0000-000000000001', '98100000-0000-0000-0000-000000000001',
   'member', 'Original Name', '98000000-0000-0000-0000-000000000001'),
  ('98200000-0000-0000-0000-000000000002', '98100000-0000-0000-0000-000000000001',
   'member', 'Teammate', '98000000-0000-0000-0000-000000000002'),
  ('98200000-0000-0000-0000-000000000003', '98100000-0000-0000-0000-000000000002',
   'member', 'Outsider', '98000000-0000-0000-0000-000000000003');

insert into amux.members (id, status) values
  ('98200000-0000-0000-0000-000000000001', 'active'),
  ('98200000-0000-0000-0000-000000000002', 'active'),
  ('98200000-0000-0000-0000-000000000003', 'active');

insert into amux.team_members (team_id, member_id, role) values
  ('98100000-0000-0000-0000-000000000001', '98200000-0000-0000-0000-000000000001', 'admin'),
  ('98100000-0000-0000-0000-000000000001', '98200000-0000-0000-0000-000000000002', 'member'),
  ('98100000-0000-0000-0000-000000000002', '98200000-0000-0000-0000-000000000003', 'admin');

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '98000000-0000-0000-0000-000000000001';

select results_eq(
  $query$
    select id, display_name, avatar_url, member_status, team_role
      from amux.update_current_actor_profile(
        '98200000-0000-0000-0000-000000000001', '  Updated Name  ', '  '
      )
  $query$,
  $$values ('98200000-0000-0000-0000-000000000001'::uuid,
            'Updated Name'::text, null::text, 'active'::text, 'admin'::text)$$,
  'authenticated caller can update self and read back the trimmed name and membership metadata'
);

select is(
  (select display_name from amux.actor_directory
    where id = '98200000-0000-0000-0000-000000000001'),
  'Updated Name',
  'a separate directory read sees the saved name'
);

select throws_ok(
  $$select amux.update_current_actor_profile('98200000-0000-0000-0000-000000000002', 'Spoofed')$$,
  '42501', 'actor profile update is not allowed',
  'team admin cannot update a teammate profile'
);

select throws_ok(
  $$select amux.update_current_actor_profile('98200000-0000-0000-0000-000000000003', 'Spoofed')$$,
  '42501', 'actor profile update is not allowed',
  'caller cannot update an actor in another team'
);

select is(
  (select user_email from amux.actor_directory where id = '98200000-0000-0000-0000-000000000001'),
  'profile-self@example.com',
  'directory continues to expose own contact'
);

select is(
  (select user_email from amux.actor_directory where id = '98200000-0000-0000-0000-000000000002'),
  'profile-teammate@example.com',
  'directory continues to expose same-team contact'
);

select is_empty(
  $$select * from amux.actor_user_contact('98000000-0000-0000-0000-000000000003')$$,
  'contact helper withholds contact outside the caller team'
);

select * from finish();
rollback;
