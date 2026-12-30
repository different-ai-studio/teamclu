-- Catalog paths can target APIG. Legacy Kong routes retain their own v1-only
-- constraints. The probe endpoints are never business operations.
alter table amux.app_api_operations
  drop constraint app_api_operations_path_check,
  add constraint app_api_operations_path_check check (
    octet_length(path) <= 512
    and path collate "C" ~ '^/internal/api/[A-Za-z0-9_~.-]+(/[A-Za-z0-9_~.-]+)*$'
    and path !~ '/\.{1,2}(/|$)'
    and path <> '/internal/api/health'
  );

-- Old catalogs allowed this exact v1 probe. Keep their references and allow
-- retirement updates, but do not accept a new registration at that address.
create function amux.app_api_reject_legacy_probe() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  raise exception 'app_api_reserved_probe' using errcode='23514';
end $$;
revoke all on function amux.app_api_reject_legacy_probe() from public,anon,authenticated,service_role;
create trigger reject_legacy_probe before insert or update of path on amux.app_api_operations
 for each row when (new.path='/internal/api/v1/teamclu-readiness')
 execute function amux.app_api_reject_legacy_probe();
