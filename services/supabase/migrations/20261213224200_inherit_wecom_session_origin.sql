create function amux.mint_session_with_wecom_origin(p_user_id uuid)
returns text language plpgsql volatile set search_path = ''
as $$
declare
  v_caller_id uuid := auth.uid();
  v_source_id uuid := nullif(auth.jwt()->>'session_id', '')::uuid;
  v_origin amux.wecom_account_sessions%rowtype;
  v_token text;
  v_session_id uuid;
begin
  -- Keep the existing behavior for signed callers without a session claim.
  -- GoTrue includes session_id on both initial and refreshed WeCom tokens.
  if v_source_id is null then
    return auth._mint_session(p_user_id);
  end if;

  select * into v_origin from amux.wecom_account_sessions w where w.session_id = v_source_id;

  -- Use the same lock as exchange and unlink, keyed by the original binding
  -- owner even when this access token belongs to a different Auth identity.
  if v_origin.session_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('wecom-link-user:' || v_origin.user_id::text, 0));
    if not exists (
      select 1 from amux.sso_identities i
       where i.provider = 'wecom' and i.user_id = v_origin.user_id
         and i.verified_email_linked_at = v_origin.linked_at
    ) then
      raise exception 'WeCom binding is no longer active' using errcode = '42501';
    end if;
  end if;

  -- If unlink has already deleted the source and its tracking row, its
  -- unexpired JWT must not mint a credential as if it were an email login.
  if not auth._wecom_session_is_live(v_source_id, v_caller_id) then
    raise exception 'source Auth session is no longer active' using errcode = '42501';
  end if;

  v_token := auth._mint_session(p_user_id);
  if v_origin.session_id is not null then
    v_session_id := auth._wecom_minted_session_id(p_user_id, v_token);
    if v_session_id is null then
      raise exception 'WeCom-derived session could not be tracked';
    end if;
    insert into amux.wecom_account_sessions (session_id, user_id, linked_at, derived_user_id)
    values (v_session_id, v_origin.user_id, v_origin.linked_at, p_user_id);
  end if;
  return v_token;
end
$$;

revoke all on function amux.mint_session_with_wecom_origin(uuid) from public, anon, authenticated, service_role;

-- Membership, linked-identity and support-account checks are unchanged. Only
-- the session mint inherits the provenance of the authenticated source.
create or replace function amux.switch_active_team(p_team_id uuid)
returns table(actor_id uuid, team_id uuid, refresh_token text)
language plpgsql security definer
set search_path to 'amux', 'public', 'auth', 'app'
as $function$
declare
  v_caller_id uuid := auth.uid();
  v_staff_only boolean := amux.staff_only();
  v_actor uuid;
  v_member_user_id uuid;
  v_rt text;
begin
  if v_caller_id is null then
    raise exception 'switch requires authentication' using errcode = '42501';
  end if;

  select a.id, a.user_id into v_actor, v_member_user_id
    from amux.actors a
   where a.team_id = p_team_id
     and a.user_id in (select p.id from amux.person_identities(v_caller_id) as p(id))
     -- Staff-only: never mint a session for a membership card, the caller's
     -- own included.
     and (not v_staff_only or amux.is_teamclu_identity(a.user_id))
   order by case when a.user_id = v_caller_id then 0 else 1 end, a.created_at asc
   limit 1;
  if v_actor is null then
    raise exception 'not a member of this team' using errcode = '42501';
  end if;

  if not exists (select 1 from auth.users where id = v_member_user_id) then
    raise exception 'linked team identity not found' using errcode = '42501';
  end if;

  if amux.is_support_account(v_member_user_id) then
    raise exception 'a support account''s sessions come only from a support grant' using errcode = '42501';
  end if;

  v_rt := amux.mint_session_with_wecom_origin(v_member_user_id);
  update amux.actors set last_active_at = now(), updated_at = now() where id = v_actor;
  return query select v_actor, p_team_id, v_rt;
end;
$function$;

create or replace function amux.mint_identity_session(p_user_id uuid)
returns text
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth', 'extensions'
as $function$
begin
  if auth.uid() is null then
    raise exception 'identity switch requires authentication' using errcode = '42501';
  end if;
  if not exists (select 1 from amux.list_my_identities() i where i.user_id = p_user_id) then
    raise exception 'not one of your identities' using errcode = '42501';
  end if;
  if amux.is_support_account(p_user_id) then
    raise exception 'a support account''s sessions come only from a support grant' using errcode = '42501';
  end if;
  return amux.mint_session_with_wecom_origin(p_user_id);
end;
$function$;

create or replace function amux.unlink_wecom_account(p_user_id uuid, p_flow_id uuid, p_proof_hash text)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare
  v_flow amux.wecom_email_link_flows%rowtype;
  v_link amux.sso_identities%rowtype;
  v_sessions record;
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
  if v_flow.expires_at <= clock_timestamp()
     or not auth._wecom_confirmed_email_matches(p_user_id, v_flow.verified_email) then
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

  -- A linked identity may be a different Auth user for the same person.
  -- Revoke each actual session owner using only this binding generation's IDs.
  for v_sessions in
    select coalesce(w.derived_user_id, w.user_id) as owner_id, array_agg(w.session_id) as session_ids
      from amux.wecom_account_sessions w
     where w.user_id = p_user_id and w.linked_at = v_link.verified_email_linked_at
     group by coalesce(w.derived_user_id, w.user_id)
  loop
    perform auth._wecom_revoke_sessions(v_sessions.owner_id, v_sessions.session_ids);
  end loop;

  update amux.wecom_email_link_flows set completed_user_id = p_user_id, completed_at = clock_timestamp()
   where id = p_flow_id;
  return true;
end
$$;
revoke all on function amux.unlink_wecom_account(uuid, uuid, text) from public, anon, authenticated;
grant execute on function amux.unlink_wecom_account(uuid, uuid, text) to service_role;
