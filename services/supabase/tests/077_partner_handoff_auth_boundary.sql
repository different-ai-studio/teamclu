-- 20261230170000_partner_handoff_auth_boundary.sql: verify auth-free
-- prepare_handoff_org + attach_handoff_identity flow (for Hangzhou Dev/Prod
-- where migration roles own public/amux but cannot touch auth.users).
begin;

select plan(15);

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

-- 1. Unbound tenant: regular member fails fast with P0002.
select ok(
  pg_temp.raises_sqlstate(
    $$select * from amux.prepare_handoff_org('betly', 'betly-org-split', 'Split Gym', 'u-mem', 'member')$$,
    'P0002'),
  'prepare_handoff_org refuses member of unbound tenant with P0002');

-- 2. Unbound tenant: admin JIT-provisions org and returns existing_user_id = NULL.
create temp table t (
  org_id uuid,
  existing_uid uuid,
  provisioned boolean,
  attached_uid uuid,
  was_attached boolean,
  raced_uid uuid,
  raced_attached boolean,
  reused_uid uuid,
  reused_provisioned boolean
);

insert into t (org_id, existing_uid, provisioned)
select r.org_id, r.existing_user_id, r.provisioned_org
  from amux.prepare_handoff_org('betly', 'betly-org-split', 'Split Climbing Gym', 'u-admin-1', 'admin', '13800138111') r;

select ok((select org_id is not null from t), 'prepare_handoff_org JIT-provisions org');
select is((select existing_uid from t), null, 'new user returns null existing_user_id');
select is((select provisioned from t), true, 'provisioned_org is true on first creation');

-- 3. Simulate GoTrue Admin createUser creating the auth.users row, then attach_handoff_identity links public/amux rows.
insert into auth.users (
  id, email, email_confirmed_at, encrypted_password, confirmation_token, recovery_token,
  email_change_token_new, email_change, raw_app_meta_data, aud, role, created_at, updated_at, instance_id
) values (
  '77aa0000-0000-4000-8000-000000000001', '77aa0000-0000-4000-8000-000000000001@teamclu.betly',
  now(), '', '', '', '', '', '{}'::jsonb, 'authenticated', 'authenticated',
  now(), now(), '00000000-0000-0000-0000-000000000000'
);

update t set
  attached_uid = r.user_id,
  was_attached = r.attached
from amux.attach_handoff_identity(
  'betly', 'betly-org-split', 'u-admin-1', (select org_id from t),
  '77aa0000-0000-4000-8000-000000000001', 'admin', true,
  'Alice Split', '13800138111', 'Alice.Split@Example.com'
) r;

select is((select attached_uid from t), '77aa0000-0000-4000-8000-000000000001'::uuid, 'attach_handoff_identity returns attached user_id');
select is((select was_attached from t), true, 'attached is true on first attach');
select is(
  (select u.admin_type::int from public.users u where u.id = '77aa0000-0000-4000-8000-000000000001'),
  3,
  'first provisioning admin receives admin_type 3');
select is(
  (select l.email from public.email_users_links l where l.user_id = '77aa0000-0000-4000-8000-000000000001'),
  'alice.split@example.com',
  'normalized email written to email_users_links');
select is(
  (select r.code
     from amux.org_roles_users oru
     join public.roles r on r.id = oru.role_id
    where oru.user_id = '77aa0000-0000-4000-8000-000000000001'
      and oru.org_id = (select org_id from t)
    limit 1),
  'owner',
  'first provisioning admin granted owner collaboration role');

-- 4. Concurrent attach race: second auth user id loses race cleanly and returns winner with attached = false.
update t set
  raced_uid = r.user_id,
  raced_attached = r.attached
from amux.attach_handoff_identity(
  'betly', 'betly-org-split', 'u-admin-1', (select org_id from t),
  '77aa0000-0000-4000-8000-000000000099', 'admin', false,
  'Alice Split', null, null
) r;

select is((select raced_uid from t), '77aa0000-0000-4000-8000-000000000001'::uuid, 'concurrent attach returns existing winner user_id');
select is((select raced_attached from t), false, 'concurrent attach reports attached = false');

-- 5. Repeat prepare_handoff_org immediately returns existing_user_id without needing createUser.
update t set
  reused_uid = r.existing_user_id,
  reused_provisioned = r.provisioned_org
from amux.prepare_handoff_org('betly', 'betly-org-split', 'Split Climbing Gym', 'u-admin-1', 'admin') r;

select is((select reused_uid from t), '77aa0000-0000-4000-8000-000000000001'::uuid, 'repeat prepare_handoff_org reuses existing_user_id');
select is((select reused_provisioned from t), false, 'repeat prepare_handoff_org reports provisioned_org = false');

-- 6. sso_mint_session works and anon/authenticated cannot execute either RPC.
select ok(
  amux.sso_mint_session('77aa0000-0000-4000-8000-000000000001') is not null,
  'sso_mint_session works for GoTrue-created attached handoff user');

select ok(
  not has_function_privilege('authenticated', 'amux.prepare_handoff_org(text,text,text,text,text,text)', 'execute')
  and not has_function_privilege('anon', 'amux.prepare_handoff_org(text,text,text,text,text,text)', 'execute')
  and not has_function_privilege('authenticated', 'amux.attach_handoff_identity(text,text,text,uuid,uuid,text,boolean,text,text,text)', 'execute')
  and not has_function_privilege('anon', 'amux.attach_handoff_identity(text,text,text,uuid,uuid,text,boolean,text,text,text)', 'execute'),
  'anon and authenticated cannot execute prepare_handoff_org or attach_handoff_identity');

select * from finish();
rollback;
