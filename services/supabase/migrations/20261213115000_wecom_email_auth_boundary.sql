-- Apply as the owner of auth.users. Only the existing SSO RPC owner
-- receives EXECUTE. WeCom's public-facing RPCs validate grants and proofs
-- before invoking these private Auth operations.
do $$
begin
  if current_user <> (select relowner::regrole::text from pg_class where oid = 'auth.users'::regclass) then
    raise exception 'WeCom Auth boundary must be installed by the auth.users owner';
  end if;
end
$$;

create function auth._wecom_email_candidates(p_email text, p_lock boolean)
returns uuid[] language plpgsql volatile security definer set search_path = ''
as $$
begin
  if p_lock then
    return array(select u.id from auth.users u
      where lower(btrim(u.email)) = p_email order by u.id limit 2 for update);
  end if;
  return array(select u.id from auth.users u
    where lower(btrim(u.email)) = p_email order by u.id limit 2);
end
$$;

create function auth._wecom_confirmed_email_matches(p_user_id uuid, p_email text)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from auth.users u where u.id = p_user_id and u.email_confirmed_at is not null
      and u.deleted_at is null and not u.is_sso_user and lower(btrim(u.email)) = p_email
  );
$$;

create function auth._wecom_auth_account_is_eligible(p_user_id uuid, p_org_id uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from auth.users u where u.id = p_user_id and u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= now())
      and not u.is_sso_user
      and coalesce(u.raw_app_meta_data ->> 'org_id', p_org_id::text) = p_org_id::text
  )
  and not exists (
    select 1 from auth.mfa_factors factor where factor.user_id = p_user_id and factor.status = 'verified'
  );
$$;

create function auth._wecom_create_verified_email_user(p_email text, p_org_id uuid)
returns uuid language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_user_id uuid;
  v_now timestamptz := clock_timestamp();
begin
  insert into auth.users (
    id, email, email_confirmed_at, encrypted_password, confirmation_token, recovery_token,
    email_change_token_new, email_change, raw_app_meta_data, aud, role, created_at, updated_at, instance_id
  ) values (
    gen_random_uuid(), p_email, v_now, '', '', '', '', '',
    jsonb_build_object('org_id', p_org_id, 'provider', 'email', 'providers', jsonb_build_array('email')),
    'authenticated', 'authenticated', v_now, v_now, '00000000-0000-0000-0000-000000000000'
  ) on conflict do nothing returning id into v_user_id;
  if v_user_id is not null then
    insert into auth.identities (id, provider_id, user_id, identity_data, provider, created_at, updated_at)
    values (gen_random_uuid(), v_user_id::text, v_user_id,
      jsonb_build_object('sub', v_user_id::text, 'email', p_email, 'email_verified', true),
      'email', v_now, v_now);
  end if;
  return v_user_id;
end
$$;

create function auth._wecom_minted_session_id(p_user_id uuid, p_token text)
returns uuid language sql stable security definer set search_path = ''
as $$
  select s.id from auth.refresh_tokens r
  join auth.sessions s on s.id = r.session_id
  where r.token = p_token and s.user_id = p_user_id and r.revoked is not true;
$$;

create function auth._wecom_revoke_sessions(p_user_id uuid, p_session_ids uuid[])
returns void language plpgsql volatile security definer set search_path = ''
as $$
begin
  update auth.refresh_tokens r set revoked = true from auth.sessions s
   where r.session_id = s.id and s.user_id = p_user_id and s.id = any(p_session_ids);
  delete from auth.sessions s where s.user_id = p_user_id and s.id = any(p_session_ids);
end
$$;

do $$
declare
  v_owner name;
  v_helper regprocedure;
begin
  select r.rolname into strict v_owner from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  join pg_roles r on r.oid = p.proowner
  where n.nspname = 'amux' and p.proname = 'sso_mint_session'
    and p.pronargs = 1 and p.proargtypes[0] = 'uuid'::regtype;
  if v_owner in ('anon', 'authenticated', 'service_role') then
    raise exception 'Invalid WeCom Auth boundary caller';
  end if;
  foreach v_helper in array array[
    'auth._wecom_email_candidates(text,boolean)'::regprocedure,
    'auth._wecom_confirmed_email_matches(uuid,text)'::regprocedure,
    'auth._wecom_auth_account_is_eligible(uuid,uuid)'::regprocedure,
    'auth._wecom_create_verified_email_user(text,uuid)'::regprocedure,
    'auth._wecom_minted_session_id(uuid,text)'::regprocedure,
    'auth._wecom_revoke_sessions(uuid,uuid[])'::regprocedure
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', v_helper);
    execute format('grant execute on function %s to %I', v_helper, v_owner);
  end loop;
end
$$;
