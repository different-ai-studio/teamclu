-- Partner login handoff cross-owner system-role boundary fix.
--
-- On Hangzhou Dev (after #2774 switched migrations to teamclu_migration_owner),
-- amux.prepare_handoff_org and amux.attach_handoff_identity from
-- 20261230170000_partner_handoff_auth_boundary.sql are SECURITY DEFINER
-- functions owned by teamclu_migration_owner. When service_role invokes them,
-- CURRENT_USER switches to teamclu_migration_owner, which does not own the
-- pre-existing amux.ensure_org_system_roles(uuid) function (PUBLIC revoked,
-- EXECUTE granted only to service_role), failing with:
--   permission denied for function ensure_org_system_roles
--
-- Inline the idempotent 4-row public.roles seed directly in both handoff RPCs
-- so neither relies on cross-owner EXECUTE privilege on
-- amux.ensure_org_system_roles(uuid) on Hangzhou Dev, Prod, Belayo, or
-- self-host.
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE.

create or replace function amux.prepare_handoff_org(
  p_provider    text,
  p_tenant_id   text,
  p_tenant_name text,
  p_subject     text,
  p_role        text default 'member',
  p_mobile      text default null
)
returns table (
  org_id           uuid,
  existing_user_id uuid,
  provisioned_org  boolean
)
language plpgsql
security definer
set search_path to 'amux', 'public', 'extensions'
as $function$
#variable_conflict use_column
declare
  v_provider        text := lower(coalesce(btrim(p_provider), ''));
  v_tenant_id       text := coalesce(btrim(p_tenant_id), '');
  v_org_name        text := nullif(btrim(p_tenant_name), '');
  v_subject         text := coalesce(btrim(p_subject), '');
  v_role            text := lower(coalesce(btrim(p_role), 'member'));
  v_mobile          text := nullif(btrim(p_mobile), '');
  v_org             uuid;
  v_id              uuid;
  v_existing_mobile text;
  v_provisioned     boolean := false;
  v_sub             text;
  v_claims          text;
begin
  if v_provider = '' or v_tenant_id = '' or v_subject = '' then
    raise exception 'provider, tenant_id and subject are required' using errcode = '22023';
  end if;
  if v_role not in ('owner', 'admin', 'member') then
    raise exception 'role must be owner, admin or member' using errcode = '22023';
  end if;

  -- Step 1: resolve existing binding, or JIT-provision for org admins/owners.
  select b.org_id into v_org
    from amux.sso_org_bindings b
   where b.provider = v_provider and b.tenant_id = v_tenant_id;

  if v_org is null then
    if v_role not in ('owner', 'admin') then
      raise exception 'this organization is not connected to TeamClu yet'
        using errcode = 'P0002';
    end if;
    if v_org_name is null then
      raise exception 'tenant_name is required to provision a new organization'
        using errcode = '22023';
    end if;

    perform pg_advisory_xact_lock(hashtextextended(
      'sso-org:' || v_provider || ':' || v_tenant_id, 0));

    select b.org_id into v_org
      from amux.sso_org_bindings b
     where b.provider = v_provider and b.tenant_id = v_tenant_id;

    if v_org is null then
      -- Blank JWT actor claims around the org INSERT so any audit trigger on
      -- public.orgs does not fail with a missing public.users FK.
      v_sub    := current_setting('request.jwt.claim.sub', true);
      v_claims := current_setting('request.jwt.claims', true);
      perform set_config('request.jwt.claim.sub', '', true);
      perform set_config('request.jwt.claims', '', true);
      insert into public.orgs (name) values (v_org_name) returning id into v_org;
      perform set_config('request.jwt.claim.sub', coalesce(v_sub, ''), true);
      perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);

      -- Seed system roles directly instead of calling amux.ensure_org_system_roles(uuid),
      -- whose owner may differ from this SECURITY DEFINER function's owner.
      insert into public.roles (name, code, description, org_id, is_system, status, sort)
      values
        ('拥有者', 'owner',   '系统角色：拥有者', v_org, true, 'active', 10),
        ('管理员', 'admin',   '系统角色：管理员', v_org, true, 'active', 20),
        ('成员',   'member',  '系统角色：成员',   v_org, true, 'active', 30),
        ('财务',   'finance', '系统角色：财务',   v_org, true, 'active', 40)
      on conflict (org_id, code) do nothing;

      insert into amux.sso_org_bindings (provider, tenant_id, org_id, tenant_name)
      values (v_provider, v_tenant_id, v_org, v_org_name);

      v_provisioned := true;
    end if;
  end if;

  -- Step 2: reuse existing live identity (repeat sign-in or migrated Belayo staff).
  select i.user_id, u.mobile into v_id, v_existing_mobile
    from amux.sso_identities i
    join public.users u on u.id = i.user_id and u.org_id = v_org and u.deleted_at is null
   where i.provider = v_provider and i.tenant_id = v_tenant_id
     and i.subject = v_subject and i.org_id = v_org;

  if v_id is not null then
    update amux.sso_identities i set last_login_at = now()
     where i.provider = v_provider and i.tenant_id = v_tenant_id
       and i.subject = v_subject and i.org_id = v_org;

    if v_mobile is not null and coalesce(btrim(v_existing_mobile), '') = '' then
      update public.users u set mobile = v_mobile where u.id = v_id;
    end if;

    return query select v_org, v_id, false;
    return;
  end if;

  return query select v_org, null::uuid, v_provisioned;
end;
$function$;

comment on function amux.prepare_handoff_org(text, text, text, text, text, text) is
  'Resolve or JIT-provision a partner handoff org binding and reuse an existing live identity if present. Never touches auth.users or cross-owner role helpers. service_role only.';

revoke all on function amux.prepare_handoff_org(text, text, text, text, text, text) from public;
grant execute on function amux.prepare_handoff_org(text, text, text, text, text, text) to service_role;

create or replace function amux.attach_handoff_identity(
  p_provider        text,
  p_tenant_id       text,
  p_subject         text,
  p_org_id          uuid,
  p_user_id         uuid,
  p_role            text default 'member',
  p_provisioned_org boolean default false,
  p_nickname        text default null,
  p_mobile          text default null,
  p_email           text default null
)
returns table (
  user_id  uuid,
  attached boolean
)
language plpgsql
security definer
set search_path to 'amux', 'public', 'extensions'
as $function$
#variable_conflict use_column
declare
  v_provider        text := lower(coalesce(btrim(p_provider), ''));
  v_tenant_id       text := coalesce(btrim(p_tenant_id), '');
  v_subject         text := coalesce(btrim(p_subject), '');
  v_role            text := lower(coalesce(btrim(p_role), 'member'));
  v_mobile          text := nullif(btrim(p_mobile), '');
  v_email           text := lower(nullif(btrim(p_email), ''));
  v_existing_id     uuid;
  v_existing_mobile text;
  v_name            text;
  v_is_owner        boolean;
  v_admin_type      int;
  v_role_code       text;
  v_role_id         uuid;
begin
  if v_provider = '' or v_tenant_id = '' or v_subject = '' or p_org_id is null or p_user_id is null then
    raise exception 'provider, tenant_id, subject, org_id and user_id are required' using errcode = '22023';
  end if;
  if v_role not in ('owner', 'admin', 'member') then
    raise exception 'role must be owner, admin or member' using errcode = '22023';
  end if;

  if not exists (
    select 1 from amux.sso_org_bindings b
     where b.provider = v_provider and b.tenant_id = v_tenant_id and b.org_id = p_org_id
  ) then
    raise exception 'this organization is not connected to TeamClu yet'
      using errcode = 'P0002';
  end if;

  -- Serialise concurrent first sign-ins for one person in this org.
  perform pg_advisory_xact_lock(hashtextextended(
    'sso:' || v_provider || ':' || v_tenant_id || ':' || v_subject || ':' || p_org_id::text, 0));

  select i.user_id, u.mobile into v_existing_id, v_existing_mobile
    from amux.sso_identities i
    join public.users u on u.id = i.user_id and u.org_id = p_org_id and u.deleted_at is null
   where i.provider = v_provider and i.tenant_id = v_tenant_id
     and i.subject = v_subject and i.org_id = p_org_id;

  if v_existing_id is not null then
    update amux.sso_identities i set last_login_at = now()
     where i.provider = v_provider and i.tenant_id = v_tenant_id
       and i.subject = v_subject and i.org_id = p_org_id;

    if v_mobile is not null and coalesce(btrim(v_existing_mobile), '') = '' then
      update public.users u set mobile = v_mobile where u.id = v_existing_id;
    end if;

    return query select v_existing_id, false;
    return;
  end if;

  -- Drop any stale link whose public.users row was deleted before attaching afresh.
  delete from amux.sso_identities i
   where i.provider = v_provider and i.tenant_id = v_tenant_id
     and i.subject = v_subject and i.org_id = p_org_id;

  v_name := coalesce(nullif(btrim(p_nickname), ''),
    case v_provider when 'betly' then 'Betly 用户' else 'SSO' end
    || ' ' || left(md5(v_subject), 4));

  v_is_owner := p_provisioned_org
    or v_role = 'owner'
    or (v_role = 'admin' and not exists (
      select 1 from public.users u
       where u.org_id = p_org_id and u.deleted_at is null and u.admin_type = 3
    ));
  v_admin_type := case when v_is_owner then 3 else 2 end;

  insert into public.users (id, auth_user_id, org_id, mobile, admin_type, nickname, email)
  values (p_user_id, p_user_id, p_org_id, coalesce(v_mobile, ''), v_admin_type, v_name, coalesce(v_email, ''));

  if v_email is not null
     and split_part(v_email, '@', 2) not in ('teamclu.email', 'teamclu.mobile', 'teamclu.' || v_provider) then
    insert into public.email_users_links (email, user_id, org_id)
    values (v_email, p_user_id, p_org_id)
    on conflict (user_id) do nothing;
  end if;

  insert into amux.sso_identities (provider, tenant_id, subject, org_id, user_id, last_login_at)
  values (v_provider, v_tenant_id, v_subject, p_org_id, p_user_id, now());

  -- Seed system roles directly instead of calling amux.ensure_org_system_roles(uuid),
  -- whose owner may differ from this SECURITY DEFINER function's owner.
  insert into public.roles (name, code, description, org_id, is_system, status, sort)
  values
    ('拥有者', 'owner',   '系统角色：拥有者', p_org_id, true, 'active', 10),
    ('管理员', 'admin',   '系统角色：管理员', p_org_id, true, 'active', 20),
    ('成员',   'member',  '系统角色：成员',   p_org_id, true, 'active', 30),
    ('财务',   'finance', '系统角色：财务',   p_org_id, true, 'active', 40)
  on conflict (org_id, code) do nothing;

  v_role_code := case
    when v_is_owner then 'owner'
    when v_role = 'admin' then 'admin'
    else 'member'
  end;

  select r.id into v_role_id
    from public.roles r
   where r.org_id = p_org_id and r.code = v_role_code and r.status = 'active'
   limit 1;

  if v_role_id is null then
    select r.id into v_role_id
      from public.roles r
     where r.org_id = p_org_id and r.code = 'member' and r.status = 'active'
     limit 1;
  end if;

  if v_role_id is not null then
    insert into amux.org_roles_users (user_id, role_id, org_id, status, is_primary)
    values (p_user_id, v_role_id, p_org_id, 'active', true)
    on conflict (user_id, role_id, store_id) do nothing;
  end if;

  return query select p_user_id, true;
end;
$function$;

comment on function amux.attach_handoff_identity(text, text, text, uuid, uuid, text, boolean, text, text, text) is
  'Attach a GoTrue-created auth user to public.users, amux.sso_identities and amux.org_roles_users for partner login handoff. Never touches auth.users or cross-owner role helpers. service_role only.';

revoke all on function amux.attach_handoff_identity(text, text, text, uuid, uuid, text, boolean, text, text, text) from public;
grant execute on function amux.attach_handoff_identity(text, text, text, uuid, uuid, text, boolean, text, text, text) to service_role;
