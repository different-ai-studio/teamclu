-- Deletion is immediate for all mapping readers. The minimal tombstone
-- prevents the legacy auto-create path from minting an independent identity
-- when the same employee next uses an older client.
alter table amux.wecom_app_login_flows add column linked_at timestamptz;
alter table amux.sso_flows add column linked_at timestamptz;
create function amux.reject_wecom_legacy_relink()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.provider = 'wecom' and new.verified_email_linked_at is null and exists (
    select 1 from amux.wecom_revoked_subjects r
     where r.tenant_id = new.tenant_id and r.subject = new.subject and r.org_id = new.org_id
  ) then
    raise exception 'WeCom identity requires verified mailbox linking' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke all on function amux.reject_wecom_legacy_relink() from public;
create trigger reject_wecom_legacy_relink before insert on amux.sso_identities
for each row execute function amux.reject_wecom_legacy_relink();

create table amux.wecom_account_sessions (
  session_id uuid primary key references auth.sessions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  linked_at timestamptz not null
);
create index wecom_account_sessions_link_idx on amux.wecom_account_sessions(user_id, linked_at);
alter table amux.wecom_account_sessions enable row level security;
revoke all on amux.wecom_account_sessions from public, anon, authenticated, service_role;

create function amux.sso_mint_session_for_binding(p_user_id uuid, p_linked_at timestamptz)
returns text language plpgsql security definer set search_path = ''
as $$
declare
  v_link amux.sso_identities%rowtype;
  v_token text;
begin
  perform pg_advisory_xact_lock(hashtextextended('wecom-link-user:' || p_user_id::text, 0));
  select i.* into v_link from amux.sso_identities i
   where i.user_id = p_user_id
   order by i.verified_email_linked_at desc nulls last limit 1;
  if not found or amux.is_support_account(p_user_id)
     or v_link.verified_email_linked_at is distinct from p_linked_at then
    raise exception 'not an eligible SSO identity' using errcode = '42501';
  end if;
  if v_link.verified_email_linked_at is not null and (
    not amux.wecom_email_account_is_eligible(p_user_id, v_link.org_id)
    or not exists (
      select 1 from amux.sso_org_bindings b
       where b.provider = v_link.provider and b.tenant_id = v_link.tenant_id and b.org_id = v_link.org_id
    )
  ) then
    raise exception 'WeCom binding is no longer eligible' using errcode = '42501';
  end if;
  v_token := auth._mint_session(p_user_id);
  if v_link.verified_email_linked_at is not null then
    insert into amux.wecom_account_sessions (session_id, user_id, linked_at)
    select r.session_id, p_user_id, v_link.verified_email_linked_at
    from auth.refresh_tokens r where r.token = v_token;
    if not found then
      raise exception 'WeCom session could not be tracked';
    end if;
  end if;
  return v_token;
end
$$;
revoke all on function amux.sso_mint_session_for_binding(uuid, timestamptz) from public, anon, authenticated;
grant execute on function amux.sso_mint_session_for_binding(uuid, timestamptz) to service_role;
create or replace function amux.sso_mint_session(p_user_id uuid)
returns text language sql security definer set search_path = ''
as $$ select amux.sso_mint_session_for_binding(p_user_id, null); $$;
revoke all on function amux.sso_mint_session(uuid) from public, anon, authenticated;
grant execute on function amux.sso_mint_session(uuid) to service_role;

create function amux.unlink_wecom_account(p_user_id uuid, p_flow_id uuid, p_proof_hash text)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare
  v_flow amux.wecom_email_link_flows%rowtype;
  v_link amux.sso_identities%rowtype;
begin
  select f.* into v_flow from amux.wecom_email_link_flows f
   where f.id = p_flow_id and f.purpose = 'unlink' and f.initiated_by = p_user_id
     and f.proof_hash = p_proof_hash and f.expires_at > clock_timestamp()
   for update;
  if not found then return false; end if;
  if v_flow.completed_user_id = p_user_id then return true; end if;

  perform pg_advisory_xact_lock(hashtextextended(
    'sso:wecom:' || v_flow.tenant_id || ':' || v_flow.subject || ':' || v_flow.org_id::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('wecom-link-user:' || p_user_id::text, 0));
  if v_flow.expires_at <= clock_timestamp() or not exists (
    select 1 from auth.users u where u.id = p_user_id and u.email_confirmed_at is not null
      and u.deleted_at is null and not u.is_sso_user and lower(btrim(u.email)) = v_flow.verified_email
  ) then
    return false;
  end if;

  delete from amux.sso_identities i
   where i.provider = 'wecom' and i.tenant_id = v_flow.tenant_id and i.org_id = v_flow.org_id
     and i.subject = v_flow.subject and i.user_id = p_user_id
     and i.verified_email_linked_at = v_flow.target_linked_at
   returning i.* into v_link;
  if not found then return false; end if;

  insert into amux.wecom_revoked_subjects (tenant_id, subject, org_id, revoked_at)
  values (v_link.tenant_id, v_link.subject, v_link.org_id, clock_timestamp())
  on conflict (tenant_id, subject, org_id) do update set revoked_at = clock_timestamp();

  update auth.refresh_tokens r set revoked = true
   where r.session_id in (
     select w.session_id from amux.wecom_account_sessions w
     where w.user_id = p_user_id and w.linked_at = v_link.verified_email_linked_at
   );
  delete from auth.sessions a where a.id in (
    select w.session_id from amux.wecom_account_sessions w
    where w.user_id = p_user_id and w.linked_at = v_link.verified_email_linked_at
  );

  update amux.wecom_email_link_flows set completed_user_id = p_user_id, completed_at = clock_timestamp()
   where id = p_flow_id;
  return true;
end
$$;
revoke all on function amux.unlink_wecom_account(uuid, uuid, text) from public, anon, authenticated;
grant execute on function amux.unlink_wecom_account(uuid, uuid, text) to service_role;

-- The user has submitted the final "verify and link" action. Pin the Auth
-- candidate derived from that flow's verified mailbox, never a browser user ID.
create function amux.confirm_wecom_email_candidate(p_flow_id uuid, p_proof_hash text)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare
  v_flow amux.wecom_email_link_flows%rowtype;
  v_users uuid[];
begin
  select f.* into v_flow from amux.wecom_email_link_flows f
   where f.id = p_flow_id and f.purpose = 'link' and f.completed_at is null
     and f.proof_hash = p_proof_hash and f.expires_at > clock_timestamp()
   for update;
  if not found then return false; end if;
  select array(select u.id from auth.users u
    where lower(btrim(u.email)) = v_flow.verified_email limit 2) into v_users;
  if cardinality(v_users) > 1
     or (v_flow.initiated_by is not null and v_flow.initiated_by is distinct from v_users[1]) then
    return false;
  end if;
  update amux.wecom_email_link_flows set expected_user_id = v_users[1] where id = p_flow_id;
  return true;
end
$$;
revoke all on function amux.confirm_wecom_email_candidate(uuid,text) from public, anon, authenticated;
grant execute on function amux.confirm_wecom_email_candidate(uuid,text) to service_role;
grant select (id, flow_id, email) on amux.wecom_email_link_challenges to service_role;
