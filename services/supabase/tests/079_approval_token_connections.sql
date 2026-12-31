-- 079_approval_token_connections.sql
--
-- Approval connections that sign a request instead of sending it: what the
-- tables allow, and the built-in action a token connection owns.
--
-- Run via:
--   cd services/supabase/tests && ./run.sh 079_approval_token_connections.sql

begin;

select plan(21);

create temporary table fx (team_id uuid, member uuid, admin_actor uuid, forward_conn uuid, token_conn uuid)
  on commit drop;

do $$
declare
  v_org uuid := gen_random_uuid();
  v_team uuid := gen_random_uuid();
  v_member uuid := gen_random_uuid(); v_member_a uuid := gen_random_uuid();
  v_forward uuid := gen_random_uuid();
  v_token uuid := gen_random_uuid();
begin
  insert into public.orgs (id, name) values (v_org, 'Token Connection Fixture');
  insert into amux.teams (id, slug, name, oid) values (v_team, 'token-conn-' || v_team::text, 'Team', v_org);
  insert into auth.users (id, email, aud, role, instance_id)
  values (v_member, 'token-conn-' || v_member::text || '@amux.test', 'authenticated', 'authenticated',
          '00000000-0000-0000-0000-000000000000')
  on conflict do nothing;
  insert into amux.actors (id, team_id, actor_type, display_name, user_id)
    values (v_member_a, v_team, 'member', 'Member', v_member);
  insert into amux.members (id, status) values (v_member_a, 'active');
  insert into amux.approval_connections (id, team_id, name, base_url, secret_ciphertext)
    values (v_forward, v_team, 'erp', 'https://erp.example.com', 'sealed');
  insert into amux.approval_connections
    (id, team_id, name, base_url, secret_ciphertext, mode, signing_key_id, signing_public_key, created_by)
  values
    (v_token, v_team, 'crm', 'https://crm.example.com', 'sealed-key', 'token', 'k_0123456789abcdef',
     E'-----BEGIN PUBLIC KEY-----\nMFkw\n-----END PUBLIC KEY-----', v_member_a);
  insert into fx values (v_team, v_member, v_member_a, v_forward, v_token);
end $$;

-- What a connection may store.
select is((select mode from amux.approval_connections where id = (select forward_conn from fx)),
  'forward', 'a connection made the old way forwards requests');
select throws_ok(
  format($q$update amux.approval_connections set signing_key_id = 'k_1' where id = %L$q$, (select forward_conn from fx)),
  '23514', null, 'a forwarding connection has no signing key');
select throws_ok(
  format($q$insert into amux.approval_connections (team_id, name, base_url, secret_ciphertext, mode)
            values (%L, 'no-key', 'https://a.example.com', 'x', 'token')$q$, (select team_id from fx)),
  '23514', null, 'a token connection needs its key');
select throws_ok(
  format($q$insert into amux.approval_connections
              (team_id, name, base_url, secret_ciphertext, mode, signing_key_id, signing_public_key)
            values (%L, 'bad-key', 'https://a.example.com', 'x', 'token', 'k_1', 'not a key')$q$,
         (select team_id from fx)),
  '23514', null, 'the public key has to be a PEM public key');
select throws_ok(
  format($q$insert into amux.approval_connections
              (team_id, name, base_url, secret_ciphertext, mode, signing_key_id, signing_public_key)
            values (%L, 'bad-kid', 'https://a.example.com', 'x', 'token', 'has space', '-----BEGIN PUBLIC KEY-----')$q$,
         (select team_id from fx)),
  '23514', null, 'the key id is a plain token');
select throws_ok(
  format($q$update amux.approval_connections set mode = 'other' where id = %L$q$, (select forward_conn from fx)),
  '23514', null, 'an unknown mode is rejected');

-- A connection is one mode for life.
select throws_ok(
  format($q$update amux.approval_connections
               set mode = 'forward', signing_key_id = null, signing_public_key = null where id = %L$q$,
         (select token_conn from fx)),
  '23514', 'a connection cannot change its mode', 'a token connection cannot become a forwarding one');
select throws_ok(
  format($q$update amux.approval_connections
               set mode = 'token', signing_key_id = 'k_1', signing_public_key = '-----BEGIN PUBLIC KEY-----'
             where id = %L$q$, (select forward_conn from fx)),
  '23514', 'a connection cannot change its mode', 'a forwarding connection cannot become a token one');

-- The built-in action.
select is(
  (select count(*) from amux.approval_actions where connection_id = (select token_conn from fx) and builtin),
  1::bigint, 'a token connection is born with one built-in action');
select is(
  (select row(a.team_id, a.code, a.name, a.kind, a.status, a.created_by)::text
     from amux.approval_actions a where a.connection_id = (select token_conn from fx)),
  (select row(f.team_id, 'connection.token_' || replace(f.token_conn::text, '-', ''), 'crm', 'api', 'active',
              f.admin_actor)::text
     from fx f),
  'it belongs to the connection''s team, carries its name, and is an active api action');
select is(
  (select count(*) from amux.approval_actions where connection_id = (select forward_conn from fx)),
  0::bigint, 'a forwarding connection gets none');

update amux.approval_connections set name = 'crm-prod' where id = (select token_conn from fx);
select is(
  (select name from amux.approval_actions where connection_id = (select token_conn from fx)),
  'crm-prod', 'renaming the connection renames what approvers see');
update amux.approval_connections set status = 'inactive' where id = (select token_conn from fx);
select is(
  (select count(*) from amux.approval_actions where connection_id = (select token_conn from fx)),
  1::bigint, 'other updates leave the built-in action alone');
update amux.approval_connections set status = 'active' where id = (select token_conn from fx);

select throws_ok(
  format($q$insert into amux.approval_actions
              (team_id, code, name, kind, builtin, params_schema, connection_id, read_request, write_request)
            values (%L, 'connection.second', 'again', 'api', true, '[]', %L, '{}', '{}')$q$,
         (select team_id from fx), (select token_conn from fx)),
  '23505', null, 'a connection has only one built-in action');
select throws_ok(
  format($q$insert into amux.approval_actions
              (team_id, code, name, kind, params_schema, connection_id, read_request, write_request)
            values (%L, 'api.rule_on_token', 'rule', 'api', '[]', %L, '{}', '{"method":"PATCH","path":"/customers/*"}')$q$,
         (select team_id from fx), (select token_conn from fx)),
  '23514', 'a token connection takes no rules or actions', 'a rule cannot be added to a token connection');
select throws_ok(
  format($q$insert into amux.approval_actions
              (team_id, code, name, kind, builtin, params_schema, connection_id, read_request, write_request)
            values (%L, 'connection.on_forward', 'x', 'api', true, '[]', %L, '{}', '{}')$q$,
         (select team_id from fx), (select forward_conn from fx)),
  '23514', 'only a token connection has a built-in action', 'a forwarding connection cannot be given one');
select throws_ok(
  format($q$update amux.approval_actions set builtin = false where connection_id = %L$q$, (select token_conn from fx)),
  '23514', null, 'the built-in action cannot be turned into a rule');
select throws_ok(
  format($q$update amux.approval_actions set kind = 'change' where connection_id = %L$q$, (select token_conn from fx)),
  '23514', null, 'the built-in action stays an api action');

-- It is used like any api action: anyone active may ask, approving needs the role.
select is(
  amux.approval_member_reason(
    (select team_id from fx), (select member from fx),
    (select id from amux.approval_actions where connection_id = (select token_conn from fx)), 'submit'),
  null, 'any active member may ask through a token connection');
select is(
  amux.approval_member_reason(
    (select team_id from fx), (select member from fx),
    (select id from amux.approval_actions where connection_id = (select token_conn from fx)), 'approve'),
  'role_missing', 'approving still needs a role set on the connection');

select ok(
  not has_function_privilege('authenticated', 'amux.approval_connections_builtin_action()', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_actions_fit_connection_mode()', 'execute')
  and not has_function_privilege('authenticated', 'amux.approval_connections_mode_fixed()', 'execute'),
  'the trigger functions are not callable by signed-in users');

select * from finish();
rollback;
