create function pg_temp.confirm(attempt uuid,guard text default 'probe_passed',err text default null,
 fingerprint text default repeat('w',43)) returns boolean language sql as $$
 select amux.app_api_confirm_provider_ready(r.environment_id,r.app_id,r.team_id,k.key_id,k.revision,
  fingerprint,attempt,r.version,guard,err,a.fc_endpoint,a.deployed_revision,a.fc_function_name)
 from amux.app_api_enrollments r join amux.apps a on a.id=r.app_id
 join amux.app_api_signing_keys k on k.app_id=a.id and k.environment_id=r.environment_id
 where r.role='provider' and r.app_id='00000000-0000-0010-0000-000000000012';
$$;
