-- 20261224120000_partner_login_handoff.sql: partner login handoff with
-- admin-first JIT org provisioning and existing migrated-user identity reuse.
begin;

select plan(21);

create or replace function pg_temp.raises_sqlstate(p_sql text, p_expected_sqlstate text)
returns boolean language plpgsql as $$
declare v_sqlstate text;
begin
  execute p_sql;
  return false;
exception when others then
  get stacked diagnostics v_sqlstate = returned_sqlstate;
  return v_sqlstate = p_expected_sqlstate;
end;
$$;

-- 1. Unbound tenant: regular member is refused with P0002.
select ok(
  pg_temp.raises_sqlstate(
    $$select * from amux.ensure_handoff_identity('betly', 'betly-org-new', 'New Gym', 'u-member-1', 'member', 'Bob')$$,
    'P0002'),
  'member of unbound tenant is refused with P0002');

-- 2. Unbound tenant: owner/admin without tenant_name is refused with 22023.
select ok(
  pg_temp.raises_sqlstate(
    $$select * from amux.ensure_handoff_identity('betly', 'betly-org-new', '  ', 'u-owner-1', 'owner', 'Boss')$$,
    '22023'),
  'provisioning without tenant_name is refused');

-- 3. Invalid role is refused with 22023.
select ok(
  pg_temp.raises_sqlstate(
    $$select * from amux.ensure_handoff_identity('betly', 'betly-org-new', 'New Gym', 'u-owner-1', 'superman', 'Boss')$$,
    '22023'),
  'invalid role is refused');

-- 4. Unbound tenant: first admin/owner JIT-provisions org, binding, owner identity and owner role.
create temp table t (
  owner_id uuid,
  org_id uuid,
  provisioned boolean,
  owner_again uuid,
  again_provisioned boolean,
  member_id uuid,
  member_org uuid,
  member_provisioned boolean,
  legacy_uid uuid,
  legacy_resolved uuid
);
grant select on t to anon, authenticated;

-- Keep testing the legacy RPC on installations where its owner can create
-- Auth rows. On split-role installations require denial, then model the
-- GoTrue admin step in the test session, as in 077.
create function pg_temp.provision(provider text, tenant text, title text, subject text,
  kind text, display text, mobile text default null, mail text default null)
returns table(user_id uuid, org_id uuid, provisioned_org boolean)
language plpgsql as $$
declare prep record; uid uuid;
begin
  if (select has_table_privilege(proowner,'auth.users','INSERT') from pg_proc
      where oid='amux.ensure_handoff_identity(text,text,text,text,text,text,text,text)'::regprocedure) then
    return query select r.user_id,r.org_id,r.provisioned_org from
      amux.ensure_handoff_identity(provider,tenant,title,subject,kind,display,mobile,mail) r;
    return;
  end if;
  select * into strict prep from amux.prepare_handoff_org(provider,tenant,title,subject,kind,mobile);
  uid := prep.existing_user_id;
  if uid is null then
    begin
      perform amux.ensure_handoff_identity(provider,tenant,title,subject,kind,display,mobile,mail);
      raise exception 'unexpected legacy Auth write';
    exception when insufficient_privilege then null;
    end;
    uid := gen_random_uuid();
    insert into auth.users(id,email,aud,role,instance_id)
      values(uid,uid::text||'@example.invalid','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
    select r.user_id into strict uid from amux.attach_handoff_identity(provider,tenant,subject,
      prep.org_id,uid,kind,prep.provisioned_org,display,mobile,mail) r;
  end if;
  return query select uid,prep.org_id,prep.provisioned_org;
end $$;

insert into t (owner_id, org_id, provisioned)
select r.user_id, r.org_id, r.provisioned_org
  from pg_temp.provision(
    'betly', 'betly-org-new', 'New Climbing Gym', 'u-owner-1', 'admin', 'Alice Boss', '13800138001', 'Alice@Example.com'
  ) r;

select ok((select owner_id is not null and org_id is not null from t), 'admin JIT-provisions user and org');
select is((select provisioned from t), true, 'provisioned_org is true on first creation');
select is(
  (select o.name from public.orgs o where o.id = (select org_id from t)),
  'New Climbing Gym',
  'provisioned org uses partner tenant_name');
select is(
  (select b.org_id from amux.sso_org_bindings b where b.provider = 'betly' and b.tenant_id = 'betly-org-new'),
  (select org_id from t),
  'binding written for betly tenant');
select is(
  (select u.admin_type::int from public.users u where u.id = (select owner_id from t)),
  3,
  'first provisioning admin receives admin_type 3');
select is(
  (select u.mobile from public.users u where u.id = (select owner_id from t)),
  '13800138001',
  'mobile saved on public.users');
select is(
  (select l.email from public.email_users_links l where l.user_id = (select owner_id from t)),
  'alice@example.com',
  'normalized email linked in email_users_links');
select is(
  (select r.code
     from amux.org_roles_users oru
     join public.roles r on r.id = oru.role_id
    where oru.user_id = (select owner_id from t) and oru.org_id = (select org_id from t)
    limit 1),
  'owner',
  'first provisioning admin granted owner collaboration role');

-- 5. Repeat login by the same person reuses identity and does not re-provision.
update t set
  owner_again = r.user_id,
  again_provisioned = r.provisioned_org
from pg_temp.provision('betly', 'betly-org-new', 'New Climbing Gym', 'u-owner-1', 'admin', 'Alice Boss') r;

select is((select owner_again from t), (select owner_id from t), 'repeat login reuses existing identity');
select is((select again_provisioned from t), false, 'repeat login reports provisioned_org = false');

-- 6. Subsequent member of the now-bound org joins the same org as admin_type 2 + member role.
update t set
  member_id = r.user_id,
  member_org = r.org_id,
  member_provisioned = r.provisioned_org
from pg_temp.provision('betly', 'betly-org-new', 'New Climbing Gym', 'u-member-1', 'member', null, '13800138002', null) r;

select is((select member_org from t), (select org_id from t), 'member lands in same provisioned org');
select is((select member_provisioned from t), false, 'member login does not re-provision org');
select is(
  (select u.admin_type::int from public.users u where u.id = (select member_id from t)),
  2,
  'regular member gets admin_type 2');
select is(
  (select r.code
     from amux.org_roles_users oru
     join public.roles r on r.id = oru.role_id
    where oru.user_id = (select member_id from t) and oru.org_id = (select org_id from t)
    limit 1),
  'member',
  'regular member granted member collaboration role');

-- 7. Migrated Belayo user with pre-seeded sso_org_bindings + sso_identities reuses original UUID.
insert into public.orgs (id, name) values ('69aa0000-0000-4000-8000-000000000001', 'Migrated Gym');
insert into auth.users (
  id, email, email_confirmed_at, encrypted_password, confirmation_token, recovery_token,
  email_change_token_new, email_change, raw_app_meta_data, aud, role, created_at, updated_at, instance_id
) values (
  '69bb0000-0000-4000-8000-000000000001', 'legacy-user@teamclu.mobile',
  now(), '', '', '', '', '', '{}'::jsonb, 'authenticated', 'authenticated',
  now(), now(), '00000000-0000-0000-0000-000000000000'
);
insert into public.users (id, auth_user_id, org_id, mobile, admin_type, nickname, email)
values ('69bb0000-0000-4000-8000-000000000001', '69bb0000-0000-4000-8000-000000000001',
        '69aa0000-0000-4000-8000-000000000001', '', 2, 'Legacy Staff', '');
insert into amux.sso_org_bindings (provider, tenant_id, org_id, tenant_name)
values ('betly', '69aa0000-0000-4000-8000-000000000001', '69aa0000-0000-4000-8000-000000000001', 'Migrated Gym');
insert into amux.sso_identities (provider, tenant_id, subject, org_id, user_id)
values ('betly', '69aa0000-0000-4000-8000-000000000001', '69bb0000-0000-4000-8000-000000000001',
        '69aa0000-0000-4000-8000-000000000001', '69bb0000-0000-4000-8000-000000000001');

update t set
  legacy_uid = '69bb0000-0000-4000-8000-000000000001',
  legacy_resolved = r.user_id
from amux.ensure_handoff_identity(
  'betly', '69aa0000-0000-4000-8000-000000000001', 'Migrated Gym',
  '69bb0000-0000-4000-8000-000000000001', 'member', 'Legacy Staff', '13900139000', null
) r;

select is((select legacy_resolved from t), (select legacy_uid from t), 'migrated user reuses pre-seeded UUID');
select is(
  (select mobile from public.users where id = (select legacy_uid from t)),
  '13900139000',
  'empty mobile on migrated user is backfilled safely');

-- 8. sso_mint_session works and clients have no direct RPC privilege.
select ok(
  amux.sso_mint_session((select owner_id from t)) is not null
  and amux.sso_mint_session((select legacy_uid from t)) is not null,
  'sso_mint_session works for both JIT and migrated handoff identities');

select ok(
  not has_function_privilege('authenticated', 'amux.ensure_handoff_identity(text,text,text,text,text,text,text,text)', 'execute')
  and not has_function_privilege('anon', 'amux.ensure_handoff_identity(text,text,text,text,text,text,text,text)', 'execute'),
  'anon and authenticated cannot execute ensure_handoff_identity');

select * from finish();
rollback;
