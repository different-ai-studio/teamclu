-- Preserve legacy App-wide enrollment, signing keys and unscoped publications.
-- New registrations reserve only their own environment, including before first
-- publication and after revocation. Unknown environment means any reservation.
create function amux.app_api_origin_namespace_reserved(p_app_id uuid,p_app_environment_id uuid)
returns boolean language sql stable security definer set search_path=pg_catalog as $$
  select exists(select from amux.app_api_enrollments where app_id=p_app_id and role='provider')
    or exists(select from amux.app_api_signing_keys where app_id=p_app_id)
    or exists(select from amux.app_api_document_publications p
      left join amux.app_api_origin_documents d on d.document_id=p.document_id and d.app_id=p.app_id
      where p.app_id=p_app_id and (d.document_id is null or p_app_environment_id is null
                                  or d.app_environment_id=p_app_environment_id))
    or exists(select from amux.app_secrets s
      where s.app_id=p_app_id and s.kind='app_api_origin_key'
        and (p_app_environment_id is null or s.app_environment_id=p_app_environment_id))
$$;
revoke all on function amux.app_api_origin_namespace_reserved(uuid,uuid) from public,anon,authenticated;
grant execute on function amux.app_api_origin_namespace_reserved(uuid,uuid) to service_role;
