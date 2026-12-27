-- Reserve the whole internal prefix at first publication, before provisioning.
-- Historical publications remain authoritative after retirement or rollback.
create or replace function amux.app_api_internal_namespace_reserved(p_app_id uuid)
returns boolean language sql stable security definer set search_path=pg_catalog,amux as $$
 select exists(select from amux.app_api_enrollments where app_id=p_app_id and role='provider')
  or exists(select from amux.app_api_signing_keys where app_id=p_app_id)
  or exists(select from amux.app_api_document_publications where app_id=p_app_id);
$$;
revoke all on function amux.app_api_internal_namespace_reserved(uuid) from public,anon,authenticated;
grant execute on function amux.app_api_internal_namespace_reserved(uuid) to service_role;
