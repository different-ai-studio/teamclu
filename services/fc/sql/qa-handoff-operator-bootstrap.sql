-- Job-local only, after bounded-publisher-bootstrap and isolated receipt bootstrap.
-- Supply manager_user_id and route_id. Provision this one-run operator LOGIN with
-- a temporary SCRAM password, VALID UNTIL run_scope.cutoff, and no memberships.
\set ON_ERROR_STOP on
begin;
create table teamclu_stage_one_qa.operator_scope (
  singleton boolean primary key default true references teamclu_stage_one_qa.run_scope(singleton),
  manager_user_id uuid not null references auth.users(id),
  route_id uuid not null
);
insert into teamclu_stage_one_qa.operator_scope (manager_user_id, route_id)
values (:'manager_user_id', :'route_id');

create function teamclu_stage_one_qa.operator_management(p_run_id uuid, p_operation text, p_args jsonb)
returns jsonb language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  scope teamclu_stage_one_qa.run_scope;
  qa teamclu_stage_one_qa.operator_scope;
  entry jsonb;
  version integer;
  current_generation bigint;
  expected_generation bigint;
  result jsonb;
begin
  select * into scope from teamclu_stage_one_qa.run_scope where run_id = p_run_id;
  select * into qa from teamclu_stage_one_qa.operator_scope where singleton;
  if scope.run_id is null or qa.manager_user_id is null or scope.cutoff <= clock_timestamp()
    or p_args->>'p_target_app_id' is distinct from scope.target_app_id::text
    or p_args->>'p_environment_id' is distinct from scope.environment_id::text
    or p_args->>'p_caller_user_id' is distinct from qa.manager_user_id::text
  then raise exception using errcode = 'PT403', message = 'QA management scope rejected'; end if;

  if p_operation = 'app_api_stage_one_list_routes' then
    return amux.app_api_stage_one_list_routes(qa.manager_user_id, scope.target_app_id, scope.environment_id);
  end if;

  entry := p_args->'p_input';
  version := (p_args->>'p_expected_version')::integer;
  if p_operation is distinct from 'app_api_stage_one_put_route'
    or p_args->>'p_route_id' is distinct from qa.route_id::text
    or entry->>'method' is distinct from 'GET' or entry->>'path' is distinct from '/internal/api/v1/stage-one-qa'
    or not coalesce(
      (version = 0 and entry->'enabled' = 'true'::jsonb and entry->'callerAppIds' = jsonb_build_array(scope.caller_app_id))
      or (version = 1 and entry->'enabled' = 'false'::jsonb and entry->'callerAppIds' = '[]'::jsonb), false)
  then raise exception using errcode = 'PT403', message = 'QA management edit rejected'; end if;

  -- Take the same locks in the same order as the native management RPC.
  perform 1 from amux.apps where id in (scope.caller_app_id, scope.target_app_id) order by id for update;
  perform amux.app_api_stage_one_lock_admin(scope.target_app_id, qa.manager_user_id);
  perform pg_advisory_xact_lock(hashtextextended(qa.route_id::text, 0));
  select generation into current_generation from amux.app_api_environments where id = scope.environment_id for update;
  expected_generation := case when version = 0 then scope.first_generation else scope.second_generation end;
  if not found or current_generation not in (expected_generation - 1, expected_generation)
    or scope.cutoff <= clock_timestamp() then
    raise exception using errcode = 'PT403', message = 'QA management cutoff reached';
  end if;
  result := amux.app_api_stage_one_put_route(qa.manager_user_id, scope.environment_id, scope.target_app_id,
    qa.route_id, version, entry, p_args->>'p_idempotency_key', array[scope.caller_app_id, scope.target_app_id]);
  if (result->>'desiredGeneration')::bigint is distinct from expected_generation then
    raise exception using errcode = 'PT409', message = 'Unexpected QA publication version';
  end if;
  return result;
end $$;

create function teamclu_stage_one_qa.operator_release(p_run_id uuid, p_generation bigint)
returns jsonb language sql volatile security definer set search_path = pg_catalog as $$
  select jsonb_build_object('environmentId', r.environment_id, 'publisherInstance', r.publisher_instance,
    'jobId', r.job_id, 'generation', r.generation, 'targetAppId', j.app_id, 'snapshotHash', r.snapshot_hash,
    'acknowledgedAt', r.acknowledged_at)
  from teamclu_stage_one_qa.run_scope s
  join amux.app_api_gateway_releases r on r.environment_id = s.environment_id and r.publisher_instance = s.run_id::text
  join amux.app_api_jobs j on j.id = r.job_id and j.environment_id = r.environment_id and j.generation = r.generation
  where s.run_id = p_run_id and s.cutoff > clock_timestamp()
    and r.generation = p_generation and r.generation in (s.first_generation, s.second_generation)
    and j.app_id = s.target_app_id and j.state = 'succeeded'
$$;

revoke all on function teamclu_stage_one_qa.operator_management(uuid, text, jsonb),
  teamclu_stage_one_qa.operator_release(uuid, bigint) from public;
revoke all on schema amux from teamclu_stage_one_qa_operator;
grant usage on schema teamclu_stage_one_qa to teamclu_stage_one_qa_operator;
grant select on teamclu_stage_one_qa.run_scope, teamclu_stage_one_qa.operator_scope to teamclu_stage_one_qa_operator;
grant execute on function teamclu_stage_one_qa.operator_management(uuid, text, jsonb),
  teamclu_stage_one_qa.operator_release(uuid, bigint) to teamclu_stage_one_qa_operator;
commit;
