-- Requires the integrated Stage 2A gateway ledger (including app_api_enrollments
-- and app_api_direct_routes.target_hash). Missing tables must stop installation.
-- Single MVCC view of the legacy source. No A1 pointers, wall clock, token,
-- environment values, forge credentials, request bodies or probe data.
create function amux.app_environment_inventory(p_app_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
-- The association comes from app_links. A contradictory dual-write
-- mirror or team outside the app org invalidates the source.
with links as not materialized (
  select l.app_id as id,l.team_id from amux.app_links l
    join amux.apps a on a.id=l.app_id and a.team_id=l.team_id
    join amux.teams t on t.id=l.team_id and t.oid=a.org_id
), routes as (
  select r.*,c.caller_app_id, p.id is not null and (c.caller_app_id is null or q.id is not null) as ready
    from amux.app_api_stage_one_routes r
    left join amux.app_api_stage_one_route_callers c on c.route_id=r.id
    left join links p on p.id=r.target_app_id and p.team_id=r.team_id
    left join links q on q.id=c.caller_app_id and q.team_id=r.team_id
    where r.target_app_id=$1 or c.caller_app_id=$1
), gateways as (
  select environment_id from routes
  union select environment_id from amux.app_api_callers where app_id=$1
  union select environment_id from amux.app_api_signing_keys where app_id=$1
  union select environment_id from amux.app_api_enrollments where app_id=$1
  union select environment_id from amux.app_api_direct_routes where target_app_id=$1
), jobs as (
  select id,environment_id,state,generation from amux.app_api_jobs
    where (app_id=$1 or environment_id in (select * from gateways)) and state in ('queued','running')
), copies as (
  select id,status,stage,source_app_id,target_app_id from amux.app_copy_jobs
    where $1 in (source_app_id,target_app_id) and status not in ('failed','succeeded')
), life as (
  select id,kind,status,in_flight,updated_at,started_at,snapshot->>'archiveAttemptId' as archive
    from amux.app_lifecycle_operations where app_id=$1
), data as (
  select jsonb_build_object(
    'appId',a.id,'visibility',a.visibility,'teamId',link.team_id,'orgId',a.org_id,'creator',a.created_by_user_id,
    'slug',a.slug,'appCode',a.app_code,'functionNamingMode',a.function_naming_mode,
    'codeDomain',a.uses_app_code_domain,'customDomain',a.custom_domain,'verifiedAt',a.custom_domain_verified_at,
    'type',a.type,'deployedType',a.deployed_type,'profile',a.infra_profile,'bucket',a.oss_bucket,
    'quota',a.storage_quota_bytes,'status',a.fc_status,'provision',a.provision_status,
    'fcFunctionName',a.fc_function_name,'region',a.fc_region,'endpoint',
      case when a.fc_endpoint ~ '^https?://[A-Za-z0-9.-]+/?$' then a.fc_endpoint
           when a.fc_endpoint is not null then 'invalid' end,
    'runtime',a.runtime,'attempt',a.deploy_attempt_id,'started',a.deploy_started_at,
    'git',a.deployed_revision,'artifact',a.artifact_verification->>'revision',
    'auth',a.auth_mode,'priorAuth',a.deployed_auth_mode,
    'policy',encode(sha256(convert_to(jsonb_build_array(a.auth_audience,a.auth_scope,a.auth_rules,a.oauth_app_id,a.oauth_client_id)::text,'UTF8')),'hex'),
    'variables',a.env_updated_at,'deployed',a.env_deployed_at,
    'hosted',f.auth_kind='gitea_deploy_key',
    'remote',case when f.remote_url ~ '^(https?://|ssh://git@|git@)[A-Za-z0-9.:-]+[/:][A-Za-z0-9_./-]+$'
      then f.remote_url when f.remote_url is not null then 'unreadable' end,
    'forgeUpdated',f.updated_at,
    'history',array(select to_jsonb(l) from life l order by started_at,id),
    'receipts',array(select jsonb_build_object('operation',operation_id,'attempt',attempt_id,
      'markerHash',encode(sha256(convert_to(provider_deploy_marker,'UTF8')),'hex'),
      'functionId',provider_function_id,'artifact',artifact_identity,'kind',artifact_kind,'revision',app_revision)
      from amux.app_api_stage_one_deploy_receipts where app_id=$1 order by operation_id),
    'credentials',array(select encode(sha256(convert_to(jsonb_build_array(kind,updated_at)::text,'UTF8')),'hex')
      from amux.app_secrets where app_id=$1 order by 1),
    'vars',array(select encode(sha256(convert_to(jsonb_build_array(key,is_secret,updated_at)::text,'UTF8')),'hex')
      from amux.app_env_vars where app_id=$1 order by 1),
    -- Claiming a job writes all three timestamps. Hash the remaining
    -- configuration so headers and body never leave the database.
    'cron',array(select jsonb_build_object('id',j.id,'enabled',j.enabled,'config',
      encode(sha256(convert_to((to_jsonb(j)-array['updated_at','last_run_at','next_run_at'])::text,'UTF8')),'hex'))
      from amux.app_cron_jobs j where app_id=$1 order by j.id),
    'access',array(select jsonb_build_array(principal_user_id,principal_org_id,level,source,updated_at)
      from amux.app_grants where app_id=$1 order by 1),
    'members',array(select jsonb_build_array(x.id,x.user_id,x.team_id)
      from amux.actors x join amux.teams t on t.id=x.team_id where t.oid=a.org_id order by 1),
    'delegates',array(select jsonb_build_array(delegate_user_id,principal_user_id,source_agent_id)
      from amux.app_delegations where principal_user_id=a.created_by_user_id
      or principal_user_id in (select principal_user_id from amux.app_grants where app_id=$1) order by 1),
    'copies',array(select to_jsonb(c) from copies c order by id),
    'jobs',array(select to_jsonb(j) from jobs j order by id),
    'operations',array_remove(array[
      case when a.provision_status in ('seeding','pending') then 'initialize' end,
      case when a.fc_status in ('awaiting_build','building','deploying') or a.deploy_token is not null then 'deploy' end,
      case when a.fc_status='uninstalling' then 'uninstall' end,
      case when exists(select from copies) then 'copy' end,
      case when exists(select from life where in_flight) then 'callback' end,
      case when exists(select from life where status in ('pending','running')) then 'lease' end,
      case when exists(select from jobs) or exists(select from amux.app_api_key_jobs where app_id=$1)
        or exists(select from amux.app_api_enrollments where app_id=$1 and state in ('provisioning_key','waiting_projection','waiting_deploy','verifying'))
        then 'publish' end],null)
  ) || jsonb_build_object(
    'grants',array(select jsonb_build_object('gatewayId',e.id,
      'mappingsReady',not exists(select from routes where environment_id=e.id and not ready),
      'intended',array(select concat_ws('/',id,target_app_id,caller_app_id,enabled,version)
        from routes where environment_id=e.id order by 1),
      -- Preserve direct publication ACKs as opaque references. Never expand
      -- a callers_hash into assumed permissions or infer actual Kong traffic.
      'actual',array(select encode(sha256(convert_to(jsonb_build_array(generation,target_app_id,method,path,
        encode(callers_hash,'hex'),encode(target_hash,'hex'))::text,'UTF8')),'hex')
        from amux.app_api_direct_routes where environment_id=e.id and
        (target_app_id=$1 or target_app_id in (select target_app_id from routes where environment_id=e.id)) order by 1),
      'generation',e.generation,'applied',e.applied_generation)
      from amux.app_api_environments e where e.id in (select * from gateways) order by e.id),
    'identities',array(select jsonb_build_array(environment_id,id,credential_revision,deployed_revision,deployed_attempt_id)
      from amux.app_api_callers where app_id=$1 order by 1),
    'providers',array(select jsonb_build_array(environment_id,revision,deployed_revision,deployed_attempt_id)
      from amux.app_api_signing_keys where app_id=$1 order by 1),
    'enrollments',array(select jsonb_build_array(environment_id,role,version,revision,state,updated_at)
      from amux.app_api_enrollments where app_id=$1 order by 1)
  ) as body
  from amux.apps a join links link on link.id=a.id left join amux.app_forge_repos f on f.app_id=a.id where a.id=$1
)
select body || jsonb_build_object('revision',encode(sha256(convert_to(body::text,'UTF8')),'hex')) from data
$$;

create function amux.app_environment_source_revision(p_app_id uuid) returns text
language sql stable set search_path=pg_catalog as $$
  select amux.app_environment_inventory($1)->>'revision'
$$;
revoke all on function amux.app_environment_inventory(uuid),amux.app_environment_source_revision(uuid) from public,anon,authenticated;
grant execute on function amux.app_environment_inventory(uuid),amux.app_environment_source_revision(uuid) to service_role;
