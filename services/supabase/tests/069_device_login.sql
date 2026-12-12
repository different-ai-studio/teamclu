-- 20261212090000_device_login.sql: a desktop shows a QR code, a phone claims
-- it, the desktop confirms, and only then does the phone get a session.
begin;

select plan(30);

create or replace function pg_temp.as_user(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_user::text, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;

create or replace function pg_temp.h(p text)
returns text language sql immutable as $$ select encode(sha256(convert_to(p, 'utf8')), 'hex') $$;

insert into public.orgs (id, name) values ('69aa0000-0000-4000-8000-000000000001', 'Device login org');
insert into auth.users (id, email, aud, role, instance_id) values
  ('69aa0001-0000-4000-8000-000000000001', 'device-alice@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('69aa0001-0000-4000-8000-000000000002', 'device-bob@amux.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');
insert into public.users (id, auth_user_id, org_id, mobile, admin_type, nickname, email) values
  ('69aa0001-0000-4000-8000-000000000001', '69aa0001-0000-4000-8000-000000000001',
   '69aa0000-0000-4000-8000-000000000001', '', 2, '丽姿', '');

create temp table t (login uuid, second uuid);
grant select, insert, update on t to anon, authenticated;
insert into t default values;

-- ── start ────────────────────────────────────────────────────────────────
select throws_ok(
  format($$ select * from amux.device_login_start(%L) $$, pg_temp.h('code-a')),
  '42501', null, 'start needs a signed-in caller');

select pg_temp.as_user('69aa0001-0000-4000-8000-000000000001');
select throws_ok(
  $$ select * from amux.device_login_start('not-a-hash') $$,
  '22023', null, 'start wants a SHA-256 hex digest');
update t set login = (select id from amux.device_login_start(pg_temp.h('code-a')));
select ok((select login is not null from t), 'start opens a login');
select is(
  (select status from amux.device_login_status((select login from t))), 'pending',
  'a new login is pending');
select throws_ok(
  format($$ select amux.device_login_decide(%L, true, '42') $$, (select login from t)),
  'P0002', null, 'nothing to decide before a phone claims it');

-- Starting again replaces the pending one.
update t set second = (select id from amux.device_login_start(pg_temp.h('code-b')));
select is(
  (select count(*)::int from amux.device_login_status((select login from t))), 0,
  'a second start drops the earlier pending login');

-- ── claim (service_role) ─────────────────────────────────────────────────
reset role;
select set_config('request.jwt.claims', '', true);
select throws_ok(
  format($$ select * from amux.device_login_claim(%L, %L, 'iPhone') $$, pg_temp.h('code-a'), pg_temp.h('claim-a')),
  'P0002', null, 'the replaced QR code no longer claims');
create temp table c as
  select * from amux.device_login_claim(pg_temp.h('code-b'), pg_temp.h('claim-b'), '  iPhone 16  ');
grant select on c to anon, authenticated;
select is((select display_name from c), '丽姿', 'a claim tells the phone whose account it is');
select matches((select match_code from c), '^[1-9][0-9]$', 'a claim gives the phone a 2-digit number to show');
select throws_ok(
  format($$ select * from amux.device_login_claim(%L, %L, 'Other phone') $$, pg_temp.h('code-b'), pg_temp.h('claim-x')),
  'P0002', null, 'a QR code is claimed once');
select is(
  (select row(status, refresh_token)::text from amux.device_login_redeem(pg_temp.h('claim-b'))),
  '(claimed,)', 'no session before the desktop confirms');
select throws_ok(
  format($$ select * from amux.device_login_redeem(%L) $$, pg_temp.h('claim-unknown')),
  'P0002', null, 'an unknown claim token is refused');

-- ── decide ───────────────────────────────────────────────────────────────
select pg_temp.as_user('69aa0001-0000-4000-8000-000000000002');
select is(
  (select count(*)::int from amux.device_login_status((select second from t))), 0,
  'another account cannot see the login');
select throws_ok(
  format($$ select amux.device_login_decide(%L, true, %L) $$, (select second from t), (select match_code from c)),
  'P0002', null, 'another account cannot approve it');

select pg_temp.as_user('69aa0001-0000-4000-8000-000000000001');
select is(
  (select row(status, device_label)::text from amux.device_login_status((select second from t))),
  '(claimed,"iPhone 16")', 'the desktop sees the claim and the trimmed device name');
select is(
  amux.device_login_decide((select second from t), true, (select match_code from c)),
  'approved', 'the desktop approves with the number the phone shows');

-- ── redeem ───────────────────────────────────────────────────────────────
reset role;
select set_config('request.jwt.claims', '', true);
create temp table r as select * from amux.device_login_redeem(pg_temp.h('claim-b'));
select is((select status from r), 'consumed', 'redeem consumes an approved login');
select is(
  (select user_id::text from auth.refresh_tokens where token = (select refresh_token from r)),
  '69aa0001-0000-4000-8000-000000000001', 'the refresh token belongs to the desktop''s account');
select is(
  (select row(status, refresh_token)::text from amux.device_login_redeem(pg_temp.h('claim-b'))),
  '(consumed,)', 'a second redeem gets no second session');

-- ── deny and expiry ──────────────────────────────────────────────────────
select pg_temp.as_user('69aa0001-0000-4000-8000-000000000001');
update t set login = (select id from amux.device_login_start(pg_temp.h('code-c')));
reset role;
select set_config('request.jwt.claims', '', true);
select lives_ok(
  format($$ select * from amux.device_login_claim(%L, %L, 'Pixel') $$, pg_temp.h('code-c'), pg_temp.h('claim-c')),
  'claim for the deny case');
select pg_temp.as_user('69aa0001-0000-4000-8000-000000000001');
select is(amux.device_login_decide((select login from t), false), 'denied', 'the desktop can deny');
reset role;
select set_config('request.jwt.claims', '', true);
select is(
  (select row(status, refresh_token)::text from amux.device_login_redeem(pg_temp.h('claim-c'))),
  '(denied,)', 'a denied login yields no session');

select pg_temp.as_user('69aa0001-0000-4000-8000-000000000001');
update t set login = (select id from amux.device_login_start(pg_temp.h('code-d')));
reset role;
update amux.device_logins set expires_at = now() - interval '1 second' where code_hash = pg_temp.h('code-d');
select throws_ok(
  format($$ select * from amux.device_login_claim(%L, %L, 'Late') $$, pg_temp.h('code-d'), pg_temp.h('claim-d')),
  'P0002', null, 'an expired QR code does not claim');

-- A wrong number denies the login outright: one guess only.
select pg_temp.as_user('69aa0001-0000-4000-8000-000000000001');
update t set login = (select id from amux.device_login_start(pg_temp.h('code-e')));
reset role;
select set_config('request.jwt.claims', '', true);
create temp table ce as
  select * from amux.device_login_claim(pg_temp.h('code-e'), pg_temp.h('claim-e'), 'iPhone');
grant select on ce to anon, authenticated;
select pg_temp.as_user('69aa0001-0000-4000-8000-000000000001');
select is(
  amux.device_login_decide((select login from t), true,
    case (select match_code from ce) when '10' then '11' else '10' end),
  'mismatch', 'approving with the wrong number is a mismatch');
select is(
  (select status from amux.device_login_status((select login from t))), 'denied',
  'and the login is denied');
select throws_ok(
  format($$ select amux.device_login_decide(%L, true, %L) $$, (select login from t), (select match_code from ce)),
  'P0002', null, 'the right number afterwards is too late');
select pg_temp.as_user('69aa0001-0000-4000-8000-000000000001');
update t set login = (select id from amux.device_login_start(pg_temp.h('code-f')));
reset role;
select set_config('request.jwt.claims', '', true);
select lives_ok(
  format($$ select * from amux.device_login_claim(%L, %L, 'iPhone') $$, pg_temp.h('code-f'), pg_temp.h('claim-f')),
  'claim for the no-number case');
select pg_temp.as_user('69aa0001-0000-4000-8000-000000000001');
select is(amux.device_login_decide((select login from t), true), 'mismatch', 'approving without the number is a mismatch');
reset role;
select set_config('request.jwt.claims', '', true);

-- ── grants ───────────────────────────────────────────────────────────────
select ok(
  not has_function_privilege('authenticated', 'amux.device_login_claim(text, text, text)', 'execute')
  and not has_function_privilege('anon', 'amux.device_login_claim(text, text, text)', 'execute')
  and not has_function_privilege('authenticated', 'amux.device_login_redeem(text)', 'execute')
  and not has_function_privilege('anon', 'amux.device_login_redeem(text)', 'execute'),
  'claim and redeem are service_role only');
select ok(
  not has_function_privilege('anon', 'amux.device_login_start(text)', 'execute')
  and not has_table_privilege('authenticated', 'amux.device_logins', 'select'),
  'anon cannot start, and the table is not readable by clients');

select * from finish();
rollback;
