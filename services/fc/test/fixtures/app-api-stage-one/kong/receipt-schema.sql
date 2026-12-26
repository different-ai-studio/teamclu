-- Additional current App columns read and written by the production receipt migration.
alter table amux.apps
  add column deploy_attempt_id uuid,
  add column deploy_use_app_code_domain boolean,
  add column uses_app_code_domain boolean,
  add column runtime text,
  add column start_spec jsonb,
  add column artifact_verification jsonb,
  add column deployed_auth_mode text,
  add column deployed_type text,
  add column env_deployed_at timestamptz,
  add column provision_error text;
