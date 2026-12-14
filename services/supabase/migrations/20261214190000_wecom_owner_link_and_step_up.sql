-- Owners may link WeCom from their signed-in settings; WeCom sessions must
-- re-verify the account mailbox before changing owner/admin roles.
--
-- 20261214150000 let org admins link and kept owners out. Owners now link too,
-- with two compensating controls:
--   * an owner's link must be started from that owner's own authenticated
--     settings (flow.initiated_by), never from a login-page WeCom scan;
--   * a session minted by WeCom sign-in (tracked in wecom_account_sessions)
--     cannot grant or revoke an owner/admin role until the account re-verifies
--     its mailbox (step-up), valid for 15 minutes on that session.
-- The Cloud API applies the same step-up to connecting or disconnecting the
-- organization's WeCom company, and mails owners on link and WeCom sign-in.

-- 1. Eligibility: the target org's system member/admin/owner roles qualify.
--    admin_type 3 qualifies only in the target org; anything higher, grants in
--    other orgs, custom roles, platform operators and support accounts do not.
create or replace function amux.wecom_email_account_is_eligible(p_user_id uuid, p_org_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select auth._wecom_auth_account_is_eligible(p_user_id, p_org_id)
  and exists (
    select 1 from public.users u
    where coalesce(u.auth_user_id, u.id) = p_user_id
      and u.org_id = p_org_id and u.deleted_at is null and u.admin_type in (2, 3)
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
      and u.deleted_at is null
      and (u.admin_type > 3 or (u.admin_type = 3 and u.org_id <> p_org_id))
  )
  and not exists (
    select 1 from amux.org_roles_users grant_row
    join public.roles r on r.id = grant_row.role_id
    where grant_row.user_id = p_user_id and grant_row.status = 'active'
      and grant_row.deleted_at is null
      and (grant_row.expires_at is null or grant_row.expires_at > now())
      and r.status = 'active'
      and (grant_row.org_id <> p_org_id or not r.is_system or r.code not in ('member', 'admin', 'owner'))
  )
  and not exists (
    select 1 from public.roles_users grant_row
    join public.roles r on r.id = grant_row.role_id
    where grant_row.user_id = p_user_id and grant_row.status = 'active'
      and (grant_row.expires_at is null or grant_row.expires_at > now())
      and r.status = 'active'
      and (grant_row.org_id <> p_org_id or not r.is_system or r.code not in ('member', 'admin', 'owner'))
  )
  and not exists (
    select 1 from amux.actors a
    join amux.team_members tm on tm.member_id = a.id and tm.team_id = a.team_id
    join amux.members m on m.id = a.id
    join amux.teams t on t.id = a.team_id
    where a.user_id = p_user_id and m.status = 'active'
      and t.oid is distinct from p_org_id
  );
$$;

-- 2. Completion: unchanged except that an owner must have started the flow
--    from their own settings, and the existing identity may be admin_type 3.
create or replace function amux.complete_wecom_email_link(p_flow_id uuid, p_proof_hash text)
returns table(result text, user_id uuid)
language plpgsql security definer
set search_path = ''
as $$
declare
  v_flow amux.wecom_email_link_flows%rowtype;
  v_mapping amux.sso_identities%rowtype;
  v_accounts uuid[];
  v_account uuid;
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
       or not auth._wecom_confirmed_email_matches(v_mapping.user_id, v_flow.verified_email)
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

  v_accounts := auth._wecom_email_candidates(v_flow.verified_email, true);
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
    v_account := auth._wecom_create_verified_email_user(v_flow.verified_email, v_flow.org_id);
    if v_account is null then
      -- GoTrue may have registered the same address independently. Require a
      -- fresh account check/confirmation before binding to that account.
      return query select 'account_changed'::text, null::uuid;
      return;
    end if;
    insert into public.users (id, auth_user_id, org_id, mobile, admin_type, nickname, email)
    values (v_account, v_account, v_flow.org_id, '', 2,
      '企业微信用户 ' || left(md5(v_flow.subject), 4), v_flow.verified_email);
    insert into public.email_users_links (email, user_id, org_id)
    values (v_flow.verified_email, v_account, v_flow.org_id);
    v_result := 'created';
  else
    if not auth._wecom_confirmed_email_matches(v_account, v_flow.verified_email)
       or not amux.wecom_email_account_is_eligible(v_account, v_flow.org_id) then
      return query select 'account_unavailable'::text, null::uuid;
      return;
    end if;
    -- An owner links only from their own signed-in settings, never from a
    -- WeCom scan that starts at the login page.
    if v_flow.initiated_by is distinct from v_account
       and amux.wecom_account_is_org_owner(v_account, v_flow.org_id) then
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
       and u.deleted_at is null and u.admin_type in (2, 3)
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

-- 3. The refusal reason now means "owner, but not from settings".
create or replace function amux.wecom_email_link_refusal(p_flow_id uuid, p_proof_hash text)
returns text
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_flow amux.wecom_email_link_flows%rowtype;
  v_users uuid[];
begin
  select f.* into v_flow from amux.wecom_email_link_flows f
   where f.id = p_flow_id and f.purpose = 'link'
     and f.proof_hash = p_proof_hash and f.expires_at > clock_timestamp();
  if not found or v_flow.verified_email is null then return null; end if;
  v_users := auth._wecom_email_candidates(v_flow.verified_email, false);
  if cardinality(v_users) <> 1 or v_flow.initiated_by is not distinct from v_users[1] then return null; end if;
  if amux.wecom_account_is_org_owner(v_users[1], v_flow.org_id) then return 'owner'; end if;
  return null;
end
$$;

-- 4. Step-up state. A step-up flow reuses the mailbox OTP machinery and is
--    bound to the one session it re-verifies.
alter table amux.wecom_account_sessions add column stepped_up_at timestamptz;
alter table amux.wecom_email_link_flows add column step_up_session_id uuid;

do $$
declare
  v_name text;
begin
  for v_name in
    select c.conname from pg_constraint c
     where c.conrelid = 'amux.wecom_email_link_flows'::regclass and c.contype = 'c'
       and pg_get_constraintdef(c.oid) like '%purpose%'
  loop
    execute format('alter table amux.wecom_email_link_flows drop constraint %I', v_name);
  end loop;
end
$$;
alter table amux.wecom_email_link_flows
  add constraint wecom_email_link_flows_purpose_check check (purpose in ('link', 'unlink', 'step_up')),
  add constraint wecom_email_link_flows_purpose_shape_check check (
    (purpose = 'link' and target_linked_at is null and step_up_session_id is null)
    or (purpose = 'unlink' and initiated_by is not null and target_linked_at is not null and step_up_session_id is null)
    or (purpose = 'step_up' and initiated_by is not null and target_linked_at is not null and step_up_session_id is not null));

-- Whether a session minted by WeCom sign-in still needs a mailbox re-check.
-- Sessions not minted by WeCom never do.
create function amux.wecom_session_needs_step_up(p_session_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from amux.wecom_account_sessions w
    where w.session_id = p_session_id
      and (w.stepped_up_at is null or w.stepped_up_at < now() - interval '15 minutes')
  );
$$;
revoke all on function amux.wecom_session_needs_step_up(uuid) from public, anon, authenticated;
grant execute on function amux.wecom_session_needs_step_up(uuid) to service_role;

-- Open a step-up flow for the caller's own WeCom session.
create function amux.open_wecom_step_up_flow(p_user_id uuid, p_session_id uuid, p_expires_at timestamptz)
returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  v_session amux.wecom_account_sessions%rowtype;
  v_link amux.sso_identities%rowtype;
  v_id uuid;
begin
  if p_expires_at <= clock_timestamp() or p_expires_at > clock_timestamp() + interval '30 minutes' then
    return null;
  end if;
  select w.* into v_session from amux.wecom_account_sessions w
   where w.session_id = p_session_id and coalesce(w.derived_user_id, w.user_id) = p_user_id;
  if not found then return null; end if;
  select i.* into v_link from amux.sso_identities i
   where i.provider = 'wecom' and i.user_id = v_session.user_id
     and i.verified_email_linked_at = v_session.linked_at;
  if not found then return null; end if;
  insert into amux.wecom_email_link_flows
    (tenant_id, subject, org_id, binding_created_at, expires_at, initiated_by,
     purpose, target_linked_at, step_up_session_id)
  values (v_link.tenant_id, v_link.subject, v_link.org_id, v_session.linked_at, p_expires_at, p_user_id,
     'step_up', v_session.linked_at, p_session_id)
  returning id into v_id;
  return v_id;
end
$$;
revoke all on function amux.open_wecom_step_up_flow(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function amux.open_wecom_step_up_flow(uuid, uuid, timestamptz) to service_role;

-- Record a verified step-up on the session the flow was opened for.
create function amux.complete_wecom_step_up(p_user_id uuid, p_flow_id uuid, p_proof_hash text)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
  v_flow amux.wecom_email_link_flows%rowtype;
begin
  select f.* into v_flow from amux.wecom_email_link_flows f
   where f.id = p_flow_id and f.purpose = 'step_up' and f.initiated_by = p_user_id
     and f.completed_at is null and f.proof_hash = p_proof_hash
     and f.expires_at > clock_timestamp()
   for update;
  if not found or not auth._wecom_confirmed_email_matches(p_user_id, v_flow.verified_email) then
    return false;
  end if;
  update amux.wecom_account_sessions set stepped_up_at = clock_timestamp()
   where session_id = v_flow.step_up_session_id
     and coalesce(derived_user_id, user_id) = p_user_id
     and linked_at = v_flow.target_linked_at;
  if not found then return false; end if;
  update amux.wecom_email_link_flows set completed_user_id = p_user_id, completed_at = clock_timestamp()
   where id = p_flow_id;
  return true;
end
$$;
revoke all on function amux.complete_wecom_step_up(uuid, uuid, text) from public, anon, authenticated;
grant execute on function amux.complete_wecom_step_up(uuid, uuid, text) to service_role;

-- 5. Role guard. Applies only to writes made directly by a signed-in client
--    (PostgREST role `authenticated`); SECURITY DEFINER RPCs and service-role
--    writes (team creation, invite claims, agent role inheritance) pass.
create function amux.privileged_role_change_needs_step_up(p_role_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.roles r
    where r.id = p_role_id and r.is_system and r.code in ('owner', 'admin')
  )
  and amux.wecom_session_needs_step_up(nullif(auth.jwt()->>'session_id', '')::uuid);
$$;
revoke all on function amux.privileged_role_change_needs_step_up(uuid) from public, anon;
grant execute on function amux.privileged_role_change_needs_step_up(uuid) to authenticated, service_role;

create function amux.guard_privileged_role_change()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_role uuid;
begin
  if current_user = 'authenticated' then
    if tg_op = 'DELETE' then
      v_role := old.role_id;
    else
      v_role := new.role_id;
    end if;
    if amux.privileged_role_change_needs_step_up(v_role)
       or (tg_op = 'UPDATE' and amux.privileged_role_change_needs_step_up(old.role_id)) then
      raise exception 'step_up_required'
        using errcode = '42501', hint = 'Verify the account email before changing owner or admin roles.';
    end if;
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end
$$;

create trigger guard_privileged_role_change
  before insert or update or delete on amux.org_roles_users
  for each row execute function amux.guard_privileged_role_change();
create trigger guard_privileged_role_change
  before insert or update or delete on public.roles_users
  for each row execute function amux.guard_privileged_role_change();
