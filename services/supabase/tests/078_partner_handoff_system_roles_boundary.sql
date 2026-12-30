-- 20261230180000_partner_handoff_system_roles_boundary.sql: verify
-- prepare_handoff_org and attach_handoff_identity succeed when owned by a
-- migration role that has no EXECUTE privilege on amux.ensure_org_system_roles.
begin;

select plan(12);

-- 1. Static guard: neither handoff RPC calls amux.ensure_org_system_roles
--    in executable SQL (ignoring line comments).
select ok(
  position('ensure_org_system_roles' in regexp_replace(prosrc, '--[^\n]*', '', 'g')) = 0,
  'prepare_handoff_org does not call ensure_org_system_roles')
from pg_proc
where oid = 'amux.prepare_handoff_org(text,text,text,text,text,text)'::regprocedure;

select ok(
  position('ensure_org_system_roles' in regexp_replace(prosrc, '--[^\n]*', '', 'g')) = 0,
  'attach_handoff_identity does not call ensure_org_system_roles')
from pg_proc
where oid = 'amux.attach_handoff_identity(text,text,text,uuid,uuid,text,boolean,text,text,text)'::regprocedure;

-- 2. Replicate Hangzhou Dev split ownership inside this rolled-back transaction:
--    legacy role owns ensure_org_system_roles + trg_orgs_ensure_system_roles
--    (PUBLIC revoked, service_role only); migration role owns both handoff RPCs
--    and has NO EXECUTE on ensure_org_system_roles.
do $$
begin
  create role pgtap_legacy_role_owner nologin nosuperuser bypassrls;
  create role pgtap_handoff_migration_owner nologin nosuperuser bypassrls;

  grant usage on schema amux, public, extensions, auth
    to pgtap_legacy_role_owner, pgtap_handoff_migration_owner;

  grant select, insert on table public.roles to pgtap_legacy_role_owner;

  grant select, insert, update, delete on table
    public.orgs,
    public.roles,
    public.users,
    public.email_users_links,
    amux.sso_org_bindings,
    amux.sso_identities,
    amux.org_roles_users
    to pgtap_handoff_migration_owner;

  alter function amux.ensure_org_system_roles(uuid)
    owner to pgtap_legacy_role_owner;
  revoke all on function amux.ensure_org_system_roles(uuid) from public;
  grant execute on function amux.ensure_org_system_roles(uuid) to service_role;

  alter function amux.trg_orgs_ensure_system_roles()
    owner to pgtap_legacy_role_owner;

  alter function amux.prepare_handoff_org(text, text, text, text, text, text)
    owner to pgtap_handoff_migration_owner;
  alter function amux.attach_handoff_identity(text, text, text, uuid, uuid, text, boolean, text, text, text)
    owner to pgtap_handoff_migration_owner;
end
$$;

select ok(
  not has_function_privilege(
    'pgtap_handoff_migration_owner',
    'amux.ensure_org_system_roles(uuid)'::regprocedure,
    'EXECUTE'),
  'handoff RPC owner has no EXECUTE privilege on ensure_org_system_roles');

-- 3. Invoke prepare_handoff_org as service_role for an unbound tenant (JIT org).
set local role service_role;
select
  r.org_id::text as prep_org_id,
  coalesce(r.existing_user_id::text, '') as prep_existing_uid,
  r.provisioned_org as prep_provisioned
from amux.prepare_handoff_org(
  'betly', 'betly-xowner-roles', 'Cross Owner Gym', 'u-xowner-admin', 'admin', '13800138222'
) r \gset
reset role;

select ok(:'prep_org_id'::text <> '', 'prepare_handoff_org succeeds across owners and JIT-provisions org');
select is(:'prep_existing_uid'::text, ''::text, 'prepare_handoff_org returns null existing_user_id for new user');
select is(:'prep_provisioned'::boolean, true, 'prepare_handoff_org reports provisioned_org = true');
select is(
  (select count(*)::int
     from public.roles
    where org_id = :'prep_org_id'::uuid
      and is_system
      and code in ('owner', 'admin', 'member', 'finance')),
  4,
  'prepare_handoff_org ensures all four system roles exist');

-- 4. Clear system roles to prove attach_handoff_identity re-seeds them directly
--    without needing EXECUTE on amux.ensure_org_system_roles(uuid).
delete from public.roles where org_id = :'prep_org_id'::uuid;

insert into auth.users (
  id, email, email_confirmed_at, encrypted_password, confirmation_token, recovery_token,
  email_change_token_new, email_change, raw_app_meta_data, aud, role, created_at, updated_at, instance_id
) values (
  '78aa0000-0000-4000-8000-000000000001', '78aa0000-0000-4000-8000-000000000001@teamclu.betly',
  now(), '', '', '', '', '', '{}'::jsonb, 'authenticated', 'authenticated',
  now(), now(), '00000000-0000-0000-0000-000000000000'
);

set local role service_role;
select
  r.user_id::text as attached_uid,
  r.attached as was_attached
from amux.attach_handoff_identity(
  'betly', 'betly-xowner-roles', 'u-xowner-admin', :'prep_org_id'::uuid,
  '78aa0000-0000-4000-8000-000000000001', 'admin', true,
  'Cross Owner Admin', '13800138222', 'cross.owner@example.com'
) r \gset
reset role;

select is(:'attached_uid'::uuid, '78aa0000-0000-4000-8000-000000000001'::uuid, 'attach_handoff_identity succeeds across owners and returns user_id');
select is(:'was_attached'::boolean, true, 'attach_handoff_identity reports attached = true');
select is(
  (select count(*)::int
     from public.roles
    where org_id = :'prep_org_id'::uuid
      and is_system
      and code in ('owner', 'admin', 'member', 'finance')),
  4,
  'attach_handoff_identity re-seeds missing system roles directly');
select is(
  (select r.code::text
     from amux.org_roles_users oru
     join public.roles r on r.id = oru.role_id
    where oru.user_id = '78aa0000-0000-4000-8000-000000000001'
      and oru.org_id = :'prep_org_id'::uuid
    limit 1),
  'owner'::text,
  'attach_handoff_identity assigns owner collaboration role');

-- 5. Privileges remain locked to service_role only.
select ok(
  has_function_privilege('service_role', 'amux.prepare_handoff_org(text,text,text,text,text,text)'::regprocedure, 'execute')
  and has_function_privilege('service_role', 'amux.attach_handoff_identity(text,text,text,uuid,uuid,text,boolean,text,text,text)'::regprocedure, 'execute')
  and not has_function_privilege('authenticated', 'amux.prepare_handoff_org(text,text,text,text,text,text)'::regprocedure, 'execute')
  and not has_function_privilege('anon', 'amux.prepare_handoff_org(text,text,text,text,text,text)'::regprocedure, 'execute')
  and not has_function_privilege('authenticated', 'amux.attach_handoff_identity(text,text,text,uuid,uuid,text,boolean,text,text,text)'::regprocedure, 'execute')
  and not has_function_privilege('anon', 'amux.attach_handoff_identity(text,text,text,uuid,uuid,text,boolean,text,text,text)'::regprocedure, 'execute'),
  'both handoff RPCs remain service_role only');

select * from finish();
rollback;
