begin;
select plan(11);

insert into public.orgs (id, name) values
  ('22330000-0000-4000-8000-000000000001', 'WeCom app login org'),
  ('22330000-0000-4000-8000-000000000002', 'Other org');
insert into amux.sso_org_bindings (provider, tenant_id, org_id) values
  ('wecom', 'wp2233', '22330000-0000-4000-8000-000000000001');

insert into amux.wecom_app_login_flows
  (state, app_id, org_id, tenant_id, origin, next, mode, browser_hash, expires_at, callback_at, handoff_hash)
select state, '22330000-0000-4000-8000-000000000003', '22330000-0000-4000-8000-000000000001',
       'wp2233', 'https://app.example.test', '/', 'silent', 'browser', expires_at, now(), state || '-handoff'
from (values
  ('valid', now() + interval '1 minute'),
  ('expired', now() - interval '1 second'),
  ('rebound', now() + interval '1 minute')
) as flows(state, expires_at);

set local role service_role;
select ok(not amux.consume_wecom_app_login_handoff('valid-handoff', 'wrong'), 'a different browser cannot redeem');
select ok(amux.consume_wecom_app_login_handoff('valid-handoff', 'browser'), 'the initiating browser can redeem');
select ok(not amux.consume_wecom_app_login_handoff('valid-handoff', 'browser'), 'a handoff cannot be used twice');
select ok(not amux.consume_wecom_app_login_handoff('expired-handoff', 'browser'), 'an expired handoff cannot be used');
select ok(amux.consume_wecom_app_login_code(
  '22330000-0000-4000-8000-000000000004', now() + interval '1 minute', '22330000-0000-4000-8000-000000000001', 'wp2233'
), 'the signed app code is consumed while the original binding exists');
select ok(not amux.consume_wecom_app_login_code(
  '22330000-0000-4000-8000-000000000004', now() + interval '1 minute', '22330000-0000-4000-8000-000000000001', 'wp2233'
), 'the shared ledger rejects a second spend of the same app code');
reset role;

update amux.sso_org_bindings set org_id = '22330000-0000-4000-8000-000000000002'
where provider = 'wecom' and tenant_id = 'wp2233';
select ok(not amux.consume_wecom_app_login_handoff('rebound-handoff', 'browser'), 'the binding must remain in the original org');

select ok(not amux.consume_wecom_app_login_code(
  '22330000-0000-4000-8000-000000000005', now() + interval '1 minute', '22330000-0000-4000-8000-000000000001', 'wp2233'
), 'a code issued before a rebind cannot create an app session afterward');
select is((select count(*) from amux.wecom_app_login_spent_codes), 1::bigint, 'a refused app code is left unspent');

select ok(
  not has_table_privilege('authenticated', 'amux.wecom_app_login_flows', 'select')
  and not has_table_privilege('anon', 'amux.wecom_app_login_spent_codes', 'insert'),
  'clients have no access to the application login state and replay ledger');
select ok(
  not has_function_privilege('authenticated', 'amux.consume_wecom_app_login_handoff(text,text)', 'execute')
  and not has_function_privilege('anon', 'amux.consume_wecom_app_login_handoff(text,text)', 'execute'),
  'clients cannot consume a handoff directly');

select * from finish();
rollback;
