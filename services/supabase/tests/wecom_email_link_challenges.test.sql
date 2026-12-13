begin;
select plan(13);

insert into public.orgs(id, name) values ('b1b20000-0000-4000-8000-000000000001', 'Email challenge test');
insert into amux.sso_org_bindings(provider, tenant_id, org_id)
values ('wecom', 'ww-challenge', 'b1b20000-0000-4000-8000-000000000001');
create function pg_temp.start_flow(p_subject text) returns uuid language sql as $$
  insert into amux.wecom_email_link_flows (tenant_id, subject, org_id, binding_created_at, expires_at)
  select tenant_id, p_subject, org_id, created_at, now() + interval '10 min'
    from amux.sso_org_bindings where provider = 'wecom' and tenant_id = 'ww-challenge'
  returning id;
$$;
create temp table attempt as select pg_temp.start_flow('otp-member') id;
create temp table reserved as
select amux.reserve_wecom_email_challenge((select id from attempt),
  'otp@example.test', repeat('a',64), repeat('b',64)) id;
select ok((select id is not null from reserved), 'first challenge reserves a delivery');
select is(
  amux.reserve_wecom_email_challenge((select id from attempt), 'another@example.test', repeat('a',64), repeat('b',64)),
  null::uuid, 'cannot evade resend cooldown by editing the email');
select is(
  amux.verify_wecom_email_challenge((select id from attempt), (select id from reserved), repeat('c',64), repeat('d',64)),
  false, 'wrong code is rejected');
select is(
  (select attempts_remaining from amux.wecom_email_link_challenges where id = (select id from reserved)),
  4::smallint, 'wrong code consumes exactly one attempt');
select is(
  amux.verify_wecom_email_challenge(pg_temp.start_flow('otp-other'), (select id from reserved), repeat('a',64), repeat('d',64)),
  false, 'another transaction cannot claim this code');
select is(
  amux.verify_wecom_email_challenge((select id from attempt), (select id from reserved), repeat('a',64), repeat('d',64)),
  true, 'correct code creates the mailbox proof');
select is(
  (select verified_email from amux.wecom_email_link_flows where id = (select id from attempt)),
  'otp@example.test', 'proof records the challenge address and no user is created');
select is((select count(*) from auth.users where email = 'otp@example.test'),
  0::bigint, 'mailbox verification alone never creates an account');
select is(
  amux.verify_wecom_email_challenge((select id from attempt), (select id from reserved), repeat('a',64), repeat('e',64)),
  false, 'successful challenge cannot be replayed to change the proof');

update amux.wecom_email_link_challenges
set created_at = now() - interval '61 sec'
where id = (select id from reserved);
create temp table resent as
select amux.reserve_wecom_email_challenge((select id from attempt),
  'different@example.test', repeat('e',64), repeat('b',64)) id;
select ok((select id is not null from resent), 'resend is allowed after 60 seconds');
select is(
  (select verified_email from amux.wecom_email_link_flows where id = (select id from attempt)),
  null::text, 'resend invalidates prior mailbox proof before sending');
update amux.wecom_email_link_challenges set attempts_remaining = 0 where id = (select id from resent);
select is(
  amux.verify_wecom_email_challenge((select id from attempt), (select id from resent), repeat('e',64), repeat('f',64)),
  false, 'guess limit cannot be bypassed by presenting the right code afterward');
select ok(
  not has_function_privilege('authenticated', 'amux.verify_wecom_email_challenge(uuid,uuid,text,text)', 'execute')
  and not has_table_privilege('anon', 'amux.wecom_email_link_challenges', 'select'),
  'clients cannot read challenge state or invoke proof registration');
select * from finish();
rollback;
