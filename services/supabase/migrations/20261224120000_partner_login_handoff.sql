-- Partner login handoff (Betly admin portal -> official TeamClu).
--
-- docs/specs/2026-12-24-belayo-to-prod-migration-and-partner-handoff-design.md.
--
-- A trusted partner portal (Betly) authenticates its own staff and mints a
-- short-lived one-time code through Cloud API S2S (POST /v1/auth/sso/:provider/handoff).
-- When the user clicks or pastes the resulting link in TeamClu, Cloud API
-- atomically consumes the flow and calls amux.ensure_handoff_identity:
--   - Existing bound org + existing sso_identities row -> reuses the account
--     (critical for migrated Belayo orgs whose identities are pre-populated).
--   - Unbound org + admin/owner role -> JIT-provisions public.orgs, seeds
--     system org roles, writes amux.sso_org_bindings, and mints an owner
--     identity (admin_type 3 + owner collaboration role).
--   - Unbound org + member role -> raises P0002 (org_not_connected).
--
-- Everything here stays service_role only, matching the rest of amux.sso_*.

alter table amux.sso_org_bindings drop constraint if exists sso_org_bindings_provider_check;
alter table amux.sso_org_bindings
  add constraint sso_org_bindings_provider_check
  check (provider in ('wecom', 'dingtalk', 'feishu', 'betly'));

alter table amux.sso_flows drop constraint if exists sso_flows_kind_check;
alter table amux.sso_flows
  add constraint sso_flows_kind_check
  check (kind in ('login', 'install', 'directory', 'handoff'));

alter table amux.sso_flows add column if not exists payload jsonb;

comment on column amux.sso_flows.payload is
  'Structured handoff metadata (tenant_id, tenant_name, subject, role, nickname, mobile, email) for kind=''handoff''. service_role only.';

create or replace function amux.ensure_handoff_identity(
  p_provider    text,
  p_tenant_id   text,
  p_tenant_name text,
  p_subject     text,
  p_role        text default 'member',
  p_nickname    text default null,
  p_mobile      text default null,
  p_email       text default null
)
returns table (
  user_id         uuid,
  org_id          uuid,
  provisioned_org boolean
)
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth', 'extensions'
as $function$
#variable_conflict use_column
declare
  v_provider    text := lower(coalesce(btrim(p_provider), ''));
  v_tenant_id   text := coalesce(btrim(p_tenant_id), '');
  v_org_name    text := nullif(btrim(p_tenant_name), '');
  v_subject     text := coalesce(btrim(p_subject), '');
  v_role        text := lower(coalesce(btrim(p_role), 'member'));
  v_mobile      text := nullif(btrim(p_mobile), '');
  v_email       text := lower(nullif(btrim(p_email), ''));
  v_org         uuid;
  v_id          uuid;
  v_existing_mobile text;
  v_name        text;
  v_admin_type  int;
  v_role_code   text;
  v_role_id     uuid;
  v_provisioned boolean := false;
  v_sub         text;
  v_claims      text;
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

      perform amux.ensure_org_system_roles(v_org);

      insert into amux.sso_org_bindings (provider, tenant_id, org_id, tenant_name)
      values (v_provider, v_tenant_id, v_org, v_org_name);

      v_provisioned := true;
    end if;
  end if;

  -- Step 2: serialise first sign-ins of one person in this org.
  perform pg_advisory_xact_lock(hashtextextended(
    'sso:' || v_provider || ':' || v_tenant_id || ':' || v_subject || ':' || v_org::text, 0));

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

    return query select v_id, v_org, false;
    return;
  end if;

  -- Drop any stale link whose identity row was deleted before minting afresh.
  delete from amux.sso_identities i
   where i.provider = v_provider and i.tenant_id = v_tenant_id
     and i.subject = v_subject and i.org_id = v_org;

  v_name := coalesce(nullif(btrim(p_nickname), ''),
    case v_provider when 'betly' then 'Betly 用户' else 'SSO' end
    || ' ' || left(md5(v_subject), 4));

  v_admin_type := case when v_provisioned or v_role = 'owner' then 3 else 2 end;
  v_id := gen_random_uuid();

  insert into auth.users (
    id, email, email_confirmed_at, encrypted_password, confirmation_token, recovery_token,
    email_change_token_new, email_change, raw_app_meta_data, aud, role, created_at, updated_at, instance_id
  )
  values (
    v_id, v_id::text || '@teamclu.' || v_provider,
    now(), '', '', '', '', '',
    jsonb_build_object('org_id', v_org, 'sso_provider', v_provider),
    'authenticated', 'authenticated', now(), now(), '00000000-0000-0000-0000-000000000000'
  );

  insert into public.users (id, auth_user_id, org_id, mobile, admin_type, nickname, email)
  values (v_id, v_id, v_org, coalesce(v_mobile, ''), v_admin_type, v_name, coalesce(v_email, ''));

  if v_email is not null
     and split_part(v_email, '@', 2) not in ('teamclu.email', 'teamclu.mobile', 'teamclu.' || v_provider) then
    insert into public.email_users_links (email, user_id, org_id)
    values (v_email, v_id, v_org)
    on conflict (user_id) do nothing;
  end if;

  insert into amux.sso_identities (provider, tenant_id, subject, org_id, user_id, last_login_at)
  values (v_provider, v_tenant_id, v_subject, v_org, v_id, now());

  -- Ensure system roles exist (e.g. for legacy bound orgs) and grant the initial
  -- TeamClu collaboration role in amux.org_roles_users.
  perform amux.ensure_org_system_roles(v_org);

  v_role_code := case
    when v_provisioned or v_role = 'owner' then 'owner'
    when v_role = 'admin' then 'admin'
    else 'member'
  end;

  select r.id into v_role_id
    from public.roles r
   where r.org_id = v_org and r.code = v_role_code and r.status = 'active'
   limit 1;

  if v_role_id is null then
    select r.id into v_role_id
      from public.roles r
     where r.org_id = v_org and r.code = 'member' and r.status = 'active'
     limit 1;
  end if;

  if v_role_id is not null then
    insert into amux.org_roles_users (user_id, role_id, org_id, status, is_primary)
    values (v_id, v_role_id, v_org, 'active', true)
    on conflict (user_id, role_id, store_id) do nothing;
  end if;

  return query select v_id, v_org, v_provisioned;
end;
$function$;

comment on function amux.ensure_handoff_identity(text, text, text, text, text, text, text, text) is
  'Resolve or JIT-provision a partner handoff identity. Admins/owners of an unbound tenant provision a new public.orgs + amux.sso_org_bindings row; members of an unbound tenant raise P0002. service_role only.';

revoke all on function amux.ensure_handoff_identity(text, text, text, text, text, text, text, text) from public;
grant execute on function amux.ensure_handoff_identity(text, text, text, text, text, text, text, text) to service_role;
