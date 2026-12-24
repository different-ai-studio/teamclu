create or replace function amux.ensure_sso_identity_for_org(
  p_provider text,
  p_tenant_id text,
  p_subject text,
  p_org_id uuid,
  p_nickname text default null
)
returns uuid
language plpgsql
security invoker
set search_path = pg_catalog
as $function$
begin
  -- Hold the verified binding in place through identity resolution. FOR SHARE
  -- permits other sign-ins while preventing a concurrent update or deletion.
  perform 1
    from amux.sso_org_bindings
   where provider = p_provider and tenant_id = p_tenant_id and org_id = p_org_id
     for share;
  if not found then
    raise exception 'this company is not connected to the requested organization'
      using errcode = 'P0002';
  end if;

  return amux.ensure_sso_identity(p_provider, p_tenant_id, p_subject, p_nickname);
end;
$function$;

revoke all on function amux.ensure_sso_identity_for_org(text, text, text, uuid, text) from public, anon, authenticated;
grant execute on function amux.ensure_sso_identity_for_org(text, text, text, uuid, text) to service_role;
