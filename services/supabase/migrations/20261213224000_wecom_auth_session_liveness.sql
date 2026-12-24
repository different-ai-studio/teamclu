-- Run as the Auth owner. The team/identity mint RPCs need only a boolean
-- about their signed JWT's source session, not SELECT on auth.sessions.
do $$
begin
  if current_user <> (select relowner::regrole::text from pg_class where oid = 'auth.sessions'::regclass) then
    raise exception 'WeCom session liveness must be installed by the auth.sessions owner';
  end if;
end
$$;

create function auth._wecom_session_is_live(p_session_id uuid, p_user_id uuid)
returns boolean language sql volatile security definer set search_path = ''
as $$
  select exists (
    select 1 from auth.sessions s where s.id = p_session_id and s.user_id = p_user_id
  );
$$;

revoke all on function auth._wecom_session_is_live(uuid, uuid) from public, anon, authenticated, service_role;
do $$
declare
  v_owner regrole;
  v_count integer;
  v_owners oid[];
begin
  select count(*), array_agg(distinct p.proowner) into v_count, v_owners
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'amux' and p.proname in ('switch_active_team', 'mint_identity_session')
     and p.pronargs = 1 and p.proargtypes[0] = 'uuid'::regtype;
  if v_count <> 2 or cardinality(v_owners) <> 1 then
    raise exception 'WeCom session mint RPCs must share an owner';
  end if;
  v_owner := v_owners[1]::regrole;
  if v_owner::text in ('anon', 'authenticated', 'service_role') then
    raise exception 'Invalid session mint RPC owner';
  end if;
  execute format('grant execute on function auth._wecom_session_is_live(uuid,uuid) to %s', v_owner);
end
$$;
