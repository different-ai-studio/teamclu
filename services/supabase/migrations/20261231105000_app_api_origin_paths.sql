-- Catalog paths can target APIG. Legacy Kong routes retain their own v1-only
-- constraints. The probe endpoints are never business operations.
alter table amux.app_api_operations
  drop constraint app_api_operations_path_check,
  add constraint app_api_operations_path_check check (
    octet_length(path) <= 512
    and path collate "C" ~ '^/internal/api/[A-Za-z0-9_~.-]+(/[A-Za-z0-9_~.-]+)*$'
    and path !~ '/\.{1,2}(/|$)'
    and path not in ('/internal/api/health','/internal/api/v1/teamclu-readiness')
  );
