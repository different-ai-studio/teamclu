-- Device login (#2322): a signed-in desktop shows a QR code, a phone scans it,
-- the desktop confirms, and the phone receives a session for the same account.
--
-- Built for WeCom sign-in, which has no official way to sign a third-party
-- app's *mobile* client in (the scan page only shows a QR code on a phone, and
-- WeCom's mobile SDK is for a company's self-built app only). It is not tied to
-- WeCom: any desktop account can sign its phone in this way.
--
-- Flow (FC holds the secrets; only their SHA-256 hex is stored here):
--
--   desktop  device_login_start(code_hash)          → row 'pending', 2 minutes
--   phone    device_login_claim(code_hash, claim_hash, label)
--                                                    → 'claimed', 2 more minutes,
--                                                      and a 2-digit match code
--   desktop  device_login_decide(id, approve, match_code)
--                                                    → 'approved' | 'denied' | 'mismatch'
--   phone    device_login_redeem(claim_hash)         → 'consumed' + refresh token
--
-- The desktop confirmation is the point: the QR code alone never yields a
-- session, so a photo of someone's screen is not their account. The desktop
-- must type the number the claiming phone shows, so it approves that phone
-- and not one that raced it to the code (the device label is the claimant's
-- word, and every iPhone calls itself "iPhone"). One wrong number denies the
-- login. It also stops the reverse: someone who sends a link to their own QR
-- code cannot approve the victim's phone without the number on its screen.
--
-- start / status / decide run as the signed-in desktop (auth.uid()); claim and
-- redeem run as service_role, since the phone has no session yet.
--
-- Only redeem touches the auth schema (auth._mint_session). The Hangzhou dev
-- migration owner has no privileges there, so nothing else may: no foreign key
-- to auth.users (a row lives two minutes, start clears the caller's old ones,
-- and a deleted account cannot be minted), and claim names the account from
-- public.users. On Hangzhou dev, device_login_redeem must be owned by
-- teamclu_dev_platform_function_owner like the other session-minting
-- functions; the migration owner cannot hand it over, so that is a DBA step.

create table if not exists amux.device_logins (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null,
  code_hash    text not null unique,
  claim_hash   text unique,
  device_label text,
  match_code   text check (match_code ~ '^[1-9][0-9]$'),
  status       text not null default 'pending'
               check (status in ('pending', 'claimed', 'approved', 'denied', 'consumed')),
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  claimed_at   timestamptz,
  decided_at   timestamptz,
  consumed_at  timestamptz
);

create index if not exists idx_device_logins_user on amux.device_logins (user_id);

comment on table amux.device_logins is
  'Short-lived desktop-to-phone sign-in (QR code + desktop confirmation). Only hashes of the QR code and the phone''s claim token are stored. Reached through the device_login_* functions; no direct grants.';

alter table amux.device_logins enable row level security;
revoke all on amux.device_logins from anon, authenticated;
grant select, insert, update, delete on amux.device_logins to service_role;

-- Desktop: open a login for the caller. Support accounts are refused, as in
-- mint_identity_session: their sessions come only from a support grant.
create or replace function amux.device_login_start(p_code_hash text)
returns table (id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth', 'extensions'
as $function$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if coalesce(p_code_hash, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'code_hash must be a SHA-256 hex digest' using errcode = '22023';
  end if;
  if amux.is_support_account(v_uid) then
    raise exception 'a support account cannot sign another device in' using errcode = '42501';
  end if;

  -- Old rows of this person: one live QR code at a time, and dead rows go.
  delete from amux.device_logins d
   where d.user_id = v_uid
     and (d.expires_at < now() or d.status in ('pending', 'denied', 'consumed'));

  return query
    insert into amux.device_logins (user_id, code_hash, expires_at)
    values (v_uid, p_code_hash, now() + interval '2 minutes')
    returning device_logins.id, device_logins.expires_at;
end;
$function$;

comment on function amux.device_login_start(text) is
  'Desktop: open a 2-minute device login for auth.uid() keyed by the QR code''s SHA-256. Replaces the caller''s earlier pending one.';

-- Desktop: where a login stands. 'expired' is derived, never stored.
create or replace function amux.device_login_status(p_id uuid)
returns table (status text, device_label text, expires_at timestamptz)
language sql
stable
security definer
set search_path to 'amux', 'public', 'auth', 'extensions'
as $function$
  select case when d.status in ('pending', 'claimed', 'approved') and d.expires_at < now()
              then 'expired' else d.status end,
         d.device_label,
         d.expires_at
    from amux.device_logins d
   where d.id = p_id and d.user_id = auth.uid();
$function$;

comment on function amux.device_login_status(uuid) is
  'Desktop: status of one of the caller''s device logins (pending, claimed, approved, denied, consumed, expired). No row = not found.';

-- Desktop: approve (with the number the phone shows) or deny a claimed login.
-- Returns 'approved', 'denied', or 'mismatch' — a wrong number, which denies
-- the login (one guess only). P0002 when it is not the caller's or no longer
-- waiting for a decision.
create or replace function amux.device_login_decide(p_id uuid, p_approve boolean, p_match_code text default null)
returns text
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth', 'extensions'
as $function$
declare
  v_match text;
  v_ok    boolean;
begin
  select d.match_code into v_match
    from amux.device_logins d
   where d.id = p_id and d.user_id = auth.uid()
     and d.status = 'claimed' and d.expires_at >= now()
   for update;
  if not found then
    raise exception 'no device login waiting for a decision' using errcode = 'P0002';
  end if;
  v_ok := p_approve and v_match is not null and btrim(coalesce(p_match_code, '')) = v_match;
  update amux.device_logins d
     set status = case when v_ok then 'approved' else 'denied' end,
         decided_at = now()
   where d.id = p_id;
  if p_approve and not v_ok then
    return 'mismatch';
  end if;
  return case when v_ok then 'approved' else 'denied' end;
end;
$function$;

comment on function amux.device_login_decide(uuid, boolean, text) is
  'Desktop: approve a claimed device login of the caller with the number its phone shows, or deny it. A wrong number denies it and returns mismatch. P0002 when none is waiting.';

-- Phone (service_role): claim the QR code. Each code is claimed once; the
-- phone gets two minutes to see it confirmed. Returns who it will sign in as
-- and the number the desktop must type, for the phone to show while it
-- waits. P0002 for an unknown, used or expired code.
create or replace function amux.device_login_claim(p_code_hash text, p_claim_hash text, p_device_label text)
returns table (display_name text, org_name text, expires_at timestamptz, match_code text)
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth', 'extensions'
as $function$
declare
  v_user  uuid;
  v_exp   timestamptz;
  v_match text := (10 + floor(random() * 90))::int::text;
begin
  if coalesce(p_claim_hash, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'claim_hash must be a SHA-256 hex digest' using errcode = '22023';
  end if;
  update amux.device_logins d
     set status = 'claimed',
         claim_hash = p_claim_hash,
         device_label = nullif(left(btrim(coalesce(p_device_label, '')), 64), ''),
         claimed_at = now(),
         match_code = v_match,
         expires_at = now() + interval '2 minutes'
   where d.code_hash = p_code_hash and d.status = 'pending' and d.expires_at >= now()
  returning d.user_id, d.expires_at into v_user, v_exp;
  if v_user is null then
    raise exception 'this QR code is invalid or has expired' using errcode = 'P0002';
  end if;
  return query
    select coalesce(nullif(btrim(u.nickname), ''), nullif(btrim(u.email), '')),
           o.name::text,
           v_exp,
           v_match
      from (select v_user as id) a
      left join public.users u on u.id = a.id
      left join public.orgs o on o.id = u.org_id;
end;
$function$;

comment on function amux.device_login_claim(text, text, text) is
  'Phone (service_role): claim a pending device login by its QR code hash, binding the phone''s claim token hash. P0002 for an unknown, used or expired code.';

-- Phone (service_role): poll with the claim token. Once approved, consumes the
-- login and mints a refresh token (auth._mint_session); before that, returns
-- the status with a null token. P0002 for an unknown claim token.
create or replace function amux.device_login_redeem(p_claim_hash text)
returns table (status text, refresh_token text)
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth', 'extensions'
as $function$
declare
  v_row amux.device_logins%rowtype;
begin
  select * into v_row from amux.device_logins d
   where d.claim_hash = p_claim_hash
   for update;
  if not found then
    raise exception 'unknown device login' using errcode = 'P0002';
  end if;
  if v_row.status in ('claimed', 'approved') and v_row.expires_at < now() then
    return query select 'expired'::text, null::text;
    return;
  end if;
  if v_row.status <> 'approved' then
    return query select v_row.status, null::text;
    return;
  end if;
  -- The account may have become a support account since the QR was shown.
  if amux.is_support_account(v_row.user_id) then
    raise exception 'a support account''s sessions come only from a support grant' using errcode = '42501';
  end if;
  update amux.device_logins set status = 'consumed', consumed_at = now() where id = v_row.id;
  return query select 'consumed'::text, auth._mint_session(v_row.user_id);
end;
$function$;

comment on function amux.device_login_redeem(text) is
  'Phone (service_role): status of a claimed device login; once approved, consumes it and returns a refresh token for the desktop''s account.';

revoke all on function amux.device_login_start(text) from public;
revoke all on function amux.device_login_status(uuid) from public;
revoke all on function amux.device_login_decide(uuid, boolean, text) from public;
revoke all on function amux.device_login_claim(text, text, text) from public;
revoke all on function amux.device_login_redeem(text) from public;

grant execute on function amux.device_login_start(text) to authenticated;
grant execute on function amux.device_login_status(uuid) to authenticated;
grant execute on function amux.device_login_decide(uuid, boolean, text) to authenticated;
grant execute on function amux.device_login_claim(text, text, text) to service_role;
grant execute on function amux.device_login_redeem(text) to service_role;
