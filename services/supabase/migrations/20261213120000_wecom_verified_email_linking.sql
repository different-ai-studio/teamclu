-- An employee identity can finish linking only with a proof created by the
-- server after mailbox verification. These rows grant no login privileges.
create table amux.wecom_email_link_flows (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null check (btrim(tenant_id) <> ''),
  subject text not null check (btrim(subject) <> ''),
  org_id uuid not null references public.orgs(id) on delete cascade,
  binding_created_at timestamptz not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null check (expires_at > created_at),
  verified_email text check (
    verified_email = lower(btrim(verified_email))
    and length(verified_email) <= 254
    and verified_email ~ '^[a-z0-9.!#$%&''*+/=?^_`{|}~-]+@[a-z0-9.-]+$'
    and split_part(verified_email, '@', 2) not in (
      'teamclu.wecom', 'teamclu.dingtalk', 'teamclu.feishu',
      'teamclu.email', 'teamclu.mobile', 'teamclu.support'
    )
  ),
  proof_hash text check (proof_hash ~ '^[a-f0-9]{64}$'),
  -- Set only for a flow started in the authenticated account settings.
  initiated_by uuid references auth.users(id) on delete cascade,
  purpose text not null default 'link' check (purpose in ('link', 'unlink')),
  target_linked_at timestamptz,
  check ((purpose = 'link' and target_linked_at is null)
    or (purpose = 'unlink' and initiated_by is not null and target_linked_at is not null)),
  browser_hash text check (browser_hash ~ '^[a-f0-9]{64}$'),
  sso_login_state text unique references amux.sso_flows(state) on delete cascade,
  app_login_state text unique references amux.wecom_app_login_flows(state) on delete cascade,
  prefill_state_hash text unique check (prefill_state_hash ~ '^[a-f0-9]{64}$'),
  prefill_email text,
  check (sso_login_state is null or app_login_state is null),
  expected_user_id uuid references auth.users(id) on delete cascade,
  completed_user_id uuid references auth.users(id) on delete cascade,
  completed_at timestamptz,
  check ((verified_email is null) = (proof_hash is null)),
  check (expected_user_id is null or proof_hash is not null),
  check (initiated_by is null or expected_user_id is null or initiated_by = expected_user_id),
  check ((completed_user_id is null) = (completed_at is null))
);
create index wecom_email_link_flows_expires_idx on amux.wecom_email_link_flows(expires_at);

alter table amux.wecom_email_link_flows enable row level security;
revoke all on amux.wecom_email_link_flows from public, anon, authenticated;
grant select, insert, delete on amux.wecom_email_link_flows to service_role;
grant update (verified_email, proof_hash, expected_user_id, prefill_state_hash, prefill_email)
  on amux.wecom_email_link_flows to service_role;

alter table amux.sso_identities add column verified_email_linked_at timestamptz;
create unique index sso_verified_email_one_wecom_per_user_idx
  on amux.sso_identities(user_id)
  where provider = 'wecom' and verified_email_linked_at is not null;

create table amux.wecom_revoked_subjects (
  tenant_id text not null,
  subject text not null,
  org_id uuid not null references public.orgs(id) on delete cascade,
  revoked_at timestamptz not null default now(),
  primary key (tenant_id, subject, org_id)
);
alter table amux.wecom_revoked_subjects enable row level security;
revoke all on amux.wecom_revoked_subjects from public, anon, authenticated, service_role;

-- For verified-email sign-ins, treat roles other than the built-in ordinary
-- member role as ineligible. Check both the collaboration and partner grants
-- since the Auth account may be used outside the target TeamClu organization.
create function amux.wecom_email_account_is_eligible(p_user_id uuid, p_org_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from auth.users u where u.id = p_user_id and u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= now())
      and not u.is_sso_user
      and coalesce(u.raw_app_meta_data ->> 'org_id', p_org_id::text) = p_org_id::text
  )
  and not exists (
    select 1 from auth.mfa_factors factor where factor.user_id = p_user_id and factor.status = 'verified'
  )
  and exists (
    select 1 from public.users u
    where coalesce(u.auth_user_id, u.id) = p_user_id
      and u.org_id = p_org_id and u.deleted_at is null and u.admin_type = 2
  )
  and not amux.is_platform_operator(p_user_id)
  and not amux.is_support_account(p_user_id)
  and not exists (
    select 1 from amux.person_identities(p_user_id) as related(id)
    where related.id <> p_user_id
  )
  and not exists (
    select 1 from public.users u
    where coalesce(u.auth_user_id, u.id) = p_user_id
      and u.deleted_at is null and u.admin_type > 2
  )
  and not exists (
    select 1 from amux.org_roles_users grant_row
    join public.roles r on r.id = grant_row.role_id
    where grant_row.user_id = p_user_id and grant_row.status = 'active'
      and grant_row.deleted_at is null
      and (grant_row.expires_at is null or grant_row.expires_at > now())
      and r.status = 'active' and (grant_row.org_id <> p_org_id or not r.is_system or r.code <> 'member')
  )
  and not exists (
    select 1 from public.roles_users grant_row
    join public.roles r on r.id = grant_row.role_id
    where grant_row.user_id = p_user_id and grant_row.status = 'active'
      and (grant_row.expires_at is null or grant_row.expires_at > now())
      and r.status = 'active' and (grant_row.org_id <> p_org_id or not r.is_system or r.code <> 'member')
  )
  and not exists (
    select 1 from amux.actors a
    join amux.team_members tm on tm.member_id = a.id and tm.team_id = a.team_id
    join amux.members m on m.id = a.id
    join amux.teams t on t.id = a.team_id
    where a.user_id = p_user_id and m.status = 'active'
      and (t.oid is distinct from p_org_id or tm.role in ('owner', 'admin'))
  );
$$;

revoke all on function amux.wecom_email_account_is_eligible(uuid, uuid) from public, anon, authenticated;
grant execute on function amux.wecom_email_account_is_eligible(uuid, uuid) to service_role;

create function amux.complete_wecom_email_link(p_flow_id uuid, p_proof_hash text)
returns table(result text, user_id uuid)
language plpgsql security definer
set search_path = ''
as $$
declare
  v_flow amux.wecom_email_link_flows%rowtype;
  v_mapping amux.sso_identities%rowtype;
  v_accounts uuid[];
  v_account uuid;
  v_email_confirmed boolean;
  v_target_identity uuid;
  v_result text;
  v_now timestamptz := clock_timestamp();
begin
  select f.* into v_flow from amux.wecom_email_link_flows f
   where f.id = p_flow_id and f.purpose = 'link' for update;
  if not found or v_flow.expires_at <= v_now or v_flow.proof_hash is null
     or v_flow.proof_hash is distinct from p_proof_hash then
    return query select 'invalid_proof'::text, null::uuid;
    return;
  end if;

  -- Hold the verified binding through completion. Its creation timestamp also
  -- rejects a delete/reinstall for the same organization during verification.
  perform 1 from amux.sso_org_bindings b
   where b.provider = 'wecom' and b.tenant_id = v_flow.tenant_id
     and b.org_id = v_flow.org_id and b.created_at = v_flow.binding_created_at
   for share;
  if not found then
    return query select 'binding_changed'::text, null::uuid;
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('wecom-email:' || v_flow.verified_email, 0));
  -- Share the existing SSO lock with the legacy identity creation path.
  perform pg_advisory_xact_lock(hashtextextended(
    'sso:wecom:' || v_flow.tenant_id || ':' || v_flow.subject || ':' || v_flow.org_id::text, 0));
  v_now := clock_timestamp();
  if v_flow.expires_at <= v_now then
    return query select 'invalid_proof'::text, null::uuid;
    return;
  end if;

  -- A revoked link invalidates all older pending flows without taking
  -- their row locks in the unlink transaction.
  if exists (
    select 1 from amux.wecom_revoked_subjects r where r.tenant_id = v_flow.tenant_id
      and r.org_id = v_flow.org_id and r.subject = v_flow.subject and r.revoked_at >= v_flow.created_at
  ) then
    return query select 'invalid_proof'::text, null::uuid;
    return;
  end if;

  select i.* into v_mapping from amux.sso_identities i
   where i.provider = 'wecom' and i.tenant_id = v_flow.tenant_id
     and i.subject = v_flow.subject and i.org_id = v_flow.org_id;
  if found then
    if v_mapping.verified_email_linked_at is null
       or (v_flow.initiated_by is not null and v_flow.initiated_by <> v_mapping.user_id)
       or (v_flow.expected_user_id is not null and v_flow.expected_user_id <> v_mapping.user_id)
       or (v_flow.completed_user_id is not null and v_flow.completed_user_id <> v_mapping.user_id)
       or not exists (
         select 1 from auth.users u where u.id = v_mapping.user_id
         and lower(btrim(u.email)) = v_flow.verified_email and u.email_confirmed_at is not null
       )
       or not amux.wecom_email_account_is_eligible(v_mapping.user_id, v_flow.org_id) then
      return query select 'identity_conflict'::text, null::uuid;
      return;
    end if;
    update amux.wecom_email_link_flows set completed_user_id = v_mapping.user_id,
           completed_at = coalesce(completed_at, v_now)
     where id = p_flow_id;
    return query select 'resolved'::text, v_mapping.user_id;
    return;
  end if;
  if v_flow.completed_at is not null then
    return query select 'invalid_proof'::text, null::uuid;
    return;
  end if;

  select array(select u.id from auth.users u
                where lower(btrim(u.email)) = v_flow.verified_email
                order by u.id limit 2 for update) into v_accounts;
  if cardinality(v_accounts) > 1 then
    return query select 'account_unavailable'::text, null::uuid;
    return;
  end if;

  v_account := v_accounts[1];
  if v_flow.initiated_by is not null and v_flow.initiated_by is distinct from v_account then
    return query select 'account_changed'::text, null::uuid;
    return;
  end if;
  -- The legacy aliases contain only a mailbox string. A matching alias that
  -- points at another Auth account is a conflict, including a recycled mailbox.
  -- Reauthenticating a legacy alias is a separate, explicit recovery flow.
  if exists (
    select 1 from public.email_users_links l join public.users u on u.id = l.user_id
    where l.email = v_flow.verified_email and u.deleted_at is null
      and coalesce(u.auth_user_id, u.id) is distinct from v_account
  ) then
    return query select 'account_unavailable'::text, null::uuid;
    return;
  end if;

  if v_account is null then
    if v_flow.expected_user_id is not null then
      return query select 'account_changed'::text, null::uuid;
      return;
    end if;
    insert into auth.users (
      id, email, email_confirmed_at, encrypted_password, confirmation_token, recovery_token,
      email_change_token_new, email_change, raw_app_meta_data, aud, role, created_at, updated_at, instance_id
    ) values (
      gen_random_uuid(), v_flow.verified_email, v_now, '', '', '', '', '',
      jsonb_build_object('org_id', v_flow.org_id, 'provider', 'email', 'providers', jsonb_build_array('email')),
      'authenticated', 'authenticated', v_now, v_now, '00000000-0000-0000-0000-000000000000'
    ) on conflict do nothing returning id into v_account;
    if v_account is null then
      -- GoTrue may have registered the same address independently. Require a
      -- fresh account check/confirmation before binding to that account.
      return query select 'account_changed'::text, null::uuid;
      return;
    end if;
    insert into auth.identities (id, provider_id, user_id, identity_data, provider, created_at, updated_at)
    values (gen_random_uuid(), v_account::text, v_account,
      jsonb_build_object('sub', v_account::text, 'email', v_flow.verified_email, 'email_verified', true),
      'email', v_now, v_now);
    insert into public.users (id, auth_user_id, org_id, mobile, admin_type, nickname, email)
    values (v_account, v_account, v_flow.org_id, '', 2,
      '企业微信用户 ' || left(md5(v_flow.subject), 4), v_flow.verified_email);
    insert into public.email_users_links (email, user_id, org_id)
    values (v_flow.verified_email, v_account, v_flow.org_id);
    v_result := 'created';
  else
    select u.email_confirmed_at is not null into v_email_confirmed from auth.users u where u.id = v_account;
    if not v_email_confirmed or not amux.wecom_email_account_is_eligible(v_account, v_flow.org_id) then
      return query select 'account_unavailable'::text, null::uuid;
      return;
    end if;
    if v_flow.expected_user_id is distinct from v_account then
      return query select 'account_changed'::text, null::uuid;
      return;
    end if;
    -- Match the organization identity shape consumed by legacy SSO readers.
    select u.id into v_target_identity from public.users u
     where u.id = v_account and coalesce(u.auth_user_id, u.id) = v_account and u.org_id = v_flow.org_id
       and u.deleted_at is null and u.admin_type = 2
     for share;
    if not found then
      return query select 'account_unavailable'::text, null::uuid;
      return;
    end if;
    v_result := 'linked';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('wecom-link-user:' || v_account::text, 0));
  if v_flow.expires_at <= clock_timestamp() then
    -- This can occur after inserting a new Auth user. Raise to roll back all
    -- writes in this transaction instead of leaving an account without a link.
    raise exception 'WeCom mailbox proof expired' using errcode = '22023';
  end if;
  if exists (
    select 1 from amux.sso_identities i
    where i.provider = 'wecom' and i.user_id = v_account
  ) then
    return query select 'account_already_linked'::text, null::uuid;
    return;
  end if;

  insert into amux.sso_identities (provider, tenant_id, subject, org_id, user_id, verified_email_linked_at)
  values ('wecom', v_flow.tenant_id, v_flow.subject, v_flow.org_id, v_account, v_now);
  update amux.wecom_email_link_flows set completed_user_id = v_account, completed_at = v_now
   where id = p_flow_id;
  return query select v_result, v_account;
end
$$;

revoke all on function amux.complete_wecom_email_link(uuid, text) from public, anon, authenticated;
grant execute on function amux.complete_wecom_email_link(uuid, text) to service_role;
