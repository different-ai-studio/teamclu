-- 083_approval_identity_modes.sql
--
-- How a connection's tokens name people, and the mode a call and a request keep.
--
-- Run via:
--   cd services/supabase/tests && ./run.sh 083_approval_identity_modes.sql

begin;

select plan(8);

create temporary table fx (team_id uuid, conn uuid, action uuid) on commit drop;
grant select on fx to service_role;

do $$
declare
  v_org uuid := gen_random_uuid();
  v_team uuid := gen_random_uuid();
  v_conn uuid := gen_random_uuid();
begin
  insert into public.orgs (id, name) values (v_org, 'Identity Mode Fixture');
  insert into amux.teams (id, slug, name, oid) values (v_team, 'identity-mode-' || v_team::text, 'Team', v_org);
  insert into amux.approval_connections
    (id, team_id, name, base_url, secret_ciphertext, mode, signing_key_id, signing_public_key)
  values
    (v_conn, v_team, 'crm', 'https://crm.example.com', 'sealed-key', 'token', 'k_0123456789abcdef',
     E'-----BEGIN PUBLIC KEY-----\nMFkw\n-----END PUBLIC KEY-----');
  insert into fx select v_team, v_conn, id from amux.approval_actions where connection_id = v_conn and builtin;
end $$;

select set_config('role', 'service_role', true);

select is((select identity_mode from amux.approval_connections where id = (select conn from fx)),
  'email', 'a connection names people by email unless told otherwise');
select lives_ok(
  $q$update amux.approval_connections set identity_mode = 'user_id' where id = (select conn from fx)$q$,
  'a connection can switch to user ids');
select throws_ok(
  $q$update amux.approval_connections set identity_mode = 'phone' where id = (select conn from fx)$q$,
  '23514', null, 'an unknown mode is refused');

insert into amux.approval_token_calls
  (id, team_id, connection_id, requester_user_id, method, path, body_sha256, expires_at)
values ('00000000-0000-4000-8000-0000000000d1', (select team_id from fx), (select conn from fx),
        gen_random_uuid(), 'POST', '/orders', repeat('a', 64), now() + interval '5 minutes');
select is((select identity_mode from amux.approval_token_calls where id = '00000000-0000-4000-8000-0000000000d1'),
  'email', 'a call recorded without a mode is an email one');
select throws_ok(
  $q$update amux.approval_token_calls set identity_mode = 'phone' where id = '00000000-0000-4000-8000-0000000000d1'$q$,
  '23514', null, 'a call takes only a known mode');

insert into amux.approval_requests
  (id, team_id, action_id, action_version, requester_user_id, params, before_values, api_request, expires_at)
values ('00000000-0000-4000-8000-0000000000d2', (select team_id from fx), (select action from fx), 1,
        gen_random_uuid(), '{}', '{}', '{"method":"POST","path":"/orders","bodyText":""}', now() + interval '24 hours');
select is((select identity_mode from amux.approval_requests where id = '00000000-0000-4000-8000-0000000000d2'),
  'email', 'a request made without a mode is an email one');
select throws_ok(
  $q$update amux.approval_requests set identity_mode = 'phone' where id = '00000000-0000-4000-8000-0000000000d2'$q$,
  '23514', null, 'a request takes only a known mode');

update amux.approval_requests
   set identity_mode = 'user_id', status = 'approved', decided_by_user_id = gen_random_uuid(),
       expires_at = now() - interval '1 minute'
 where id = '00000000-0000-4000-8000-0000000000d2';
select amux.approval_settle_requests((select team_id from fx));
select is(
  (select array[status, identity_mode] from amux.approval_requests where id = '00000000-0000-4000-8000-0000000000d2'),
  array['expired', 'user_id'], 'a request keeps its mode through later changes');

select * from finish();
rollback;
