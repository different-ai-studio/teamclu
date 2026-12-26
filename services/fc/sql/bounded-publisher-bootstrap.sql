-- Run once as the isolated database owner after the Stage 1 migrations.
-- Supply psql variables environment_id, run_id, caller_app_id, target_app_id,
-- first_generation, second_generation and cutoff. Provision the dedicated
-- LOGIN role separately with a temporary SCRAM password, VALID UNTIL equal to
-- cutoff, and no role memberships. Use only in the Job-local database.
\set ON_ERROR_STOP on
begin;
create schema teamclu_stage_one_qa;
create table teamclu_stage_one_qa.run_scope (
  singleton boolean primary key default true check (singleton),
  environment_id uuid not null references amux.app_api_environments(id),
  run_id uuid not null,
  caller_app_id uuid not null,
  target_app_id uuid not null check (target_app_id <> caller_app_id),
  first_generation bigint not null check (first_generation > 0),
  second_generation bigint not null check (second_generation = first_generation + 1),
  cutoff timestamptz not null
);
insert into teamclu_stage_one_qa.run_scope
  (environment_id, run_id, caller_app_id, target_app_id, first_generation, second_generation, cutoff)
values (:'environment_id', :'run_id', :'caller_app_id', :'target_app_id', :'first_generation', :'second_generation', :'cutoff');

do $$
begin
  if not exists (
    select from teamclu_stage_one_qa.run_scope s
    join amux.apps a on a.id = s.caller_app_id
    join amux.apps b on b.id = s.target_app_id and b.team_id = a.team_id
    join pg_catalog.pg_roles r on r.rolname = 'teamclu_stage_one_qa_publisher'
    where current_database() = 'teamclu_stage_one_qa_' || replace(s.environment_id::text, '-', '')
      and (select count(*) from amux.app_api_environments) = 1
      and r.rolcanlogin and r.rolvaliduntil = s.cutoff
      and s.cutoff > clock_timestamp() and s.cutoff <= clock_timestamp() + interval '12 minutes'
  ) then
    raise exception 'invalid bounded publisher database seed';
  end if;
end $$;

create function teamclu_stage_one_qa.publisher_rpc(
  p_environment_id uuid, p_run_id uuid, p_operation text, p_job_id uuid,
  p_generation bigint, p_lease_token uuid, p_lease_seconds integer,
  p_snapshot_hash text, p_success boolean, p_error_code text
) returns jsonb language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  scope teamclu_stage_one_qa.run_scope;
  current_generation bigint;
  claimed amux.app_api_jobs;
  result jsonb := '[]'::jsonb;
  raw_route jsonb;
  raw_caller jsonb;
begin
  select * into scope from teamclu_stage_one_qa.run_scope s
    where s.environment_id = p_environment_id and s.run_id = p_run_id;

  if not found or scope.cutoff <= clock_timestamp() then
    raise exception using errcode = 'PQA01', message = 'bounded publication scope rejected';
  end if;

  select e.generation into current_generation from amux.app_api_environments e
    where e.id = p_environment_id for update;

  if not found or scope.cutoff <= clock_timestamp() then
    raise exception using errcode = 'PQA01', message = 'bounded publication scope rejected';
  end if;

  if p_operation = 'claim' then
    if current_generation = scope.first_generation - 1 then return result; end if;
    if current_generation not in (scope.first_generation, scope.second_generation) then
      raise exception using errcode = 'PQA01', message = 'bounded publication scope rejected';
    end if;
    if scope.cutoff <= clock_timestamp() then
      raise exception using errcode = 'PQA01', message = 'bounded publication scope rejected';
    end if;
    for claimed in select * from amux.app_api_stage_one_publisher_claim(p_environment_id, p_run_id::text, p_lease_seconds)
    loop
      if claimed.generation is distinct from current_generation or claimed.environment_id is distinct from p_environment_id
        or claimed.app_id is distinct from scope.target_app_id or claimed.lease_owner is distinct from p_run_id::text
        or claimed.state is distinct from 'running' or claimed.lease_token is null or jsonb_array_length(result) > 0
      then raise exception using errcode = 'PQA01', message = 'bounded publication scope rejected'; end if;
      result := jsonb_build_array(jsonb_build_object(
        'id', claimed.id, 'environment_id', claimed.environment_id, 'app_id', claimed.app_id,
        'generation', claimed.generation, 'lease_token', claimed.lease_token,
        'lease_owner', claimed.lease_owner, 'state', claimed.state
      ));
    end loop;
    return result;
  end if;

  if p_generation is null or p_generation is distinct from current_generation
    or p_generation not in (scope.first_generation, scope.second_generation)
    or not exists (
      select from amux.app_api_jobs j where j.environment_id = p_environment_id
        and j.id = p_job_id and j.generation = p_generation and j.app_id = scope.target_app_id
        and (
          j.lease_owner = p_run_id::text
          or (p_operation = 'finish' and p_success is true and j.state = 'succeeded' and exists (
            select from amux.app_api_gateway_releases r
            where r.environment_id = j.environment_id and r.job_id = j.id and r.generation = j.generation
              and r.publisher_instance = p_run_id::text
          ))
        )
    ) or scope.cutoff <= clock_timestamp()
  then raise exception using errcode = 'PQA01', message = 'bounded publication scope rejected'; end if;

  case p_operation
    when 'snapshot' then
      result := amux.app_api_stage_one_publisher_snapshot(p_environment_id, p_job_id, p_generation, p_lease_token);
      if result is null then return null; end if;
      if jsonb_typeof(result->'routes') is distinct from 'array'
        or jsonb_typeof(result->'callers') is distinct from 'array'
      then raise exception using errcode = 'PQA01', message = 'bounded publication scope rejected'; end if;
      if jsonb_array_length(result->'routes') = 0 and jsonb_array_length(result->'callers') = 0 then
        return jsonb_build_object('routes', result->'routes', 'callers', result->'callers');
      end if;
      if p_generation is distinct from scope.first_generation or jsonb_array_length(result->'routes') <> 1
        or jsonb_array_length(result->'callers') <> 1
      then raise exception using errcode = 'PQA01', message = 'bounded publication scope rejected'; end if;
      raw_route := result->'routes'->0;
      raw_caller := result->'callers'->0;
      if raw_route->>'targetAppId' is distinct from scope.target_app_id::text
        or raw_route->>'method' is distinct from 'GET'
        or raw_route->>'path' is distinct from '/internal/api/v1/stage-one-qa'
        or raw_route->'callerAppIds' is distinct from jsonb_build_array(scope.caller_app_id)
        or raw_caller->>'appId' is distinct from scope.caller_app_id::text
        or raw_caller->>'environmentId' is distinct from p_environment_id::text
        or raw_caller->>'teamId' is null or raw_caller->>'teamId' is distinct from raw_route->>'teamId'
      then raise exception using errcode = 'PQA01', message = 'bounded publication scope rejected'; end if;
      return jsonb_build_object('routes', result->'routes', 'callers', result->'callers');
    when 'prepare' then
      return to_jsonb(amux.app_api_stage_one_publisher_prepare(p_environment_id, p_job_id, p_generation, p_lease_token, p_snapshot_hash));
    when 'renew' then
      return to_jsonb(amux.app_api_stage_one_publisher_renew(p_environment_id, p_job_id, p_generation, p_lease_token, p_lease_seconds));
    when 'finish' then
      return to_jsonb(amux.app_api_stage_one_publisher_finish(p_environment_id, p_job_id, p_generation, p_lease_token,
        p_success, p_snapshot_hash, p_error_code));
    else raise exception using errcode = 'PQA01', message = 'bounded publication scope rejected';
  end case;
end $$;

revoke all on schema teamclu_stage_one_qa from public;
revoke all on function teamclu_stage_one_qa.publisher_rpc(uuid, uuid, text, uuid, bigint, uuid, integer, text, boolean, text) from public;
revoke all on schema amux from teamclu_stage_one_qa_publisher;
revoke all on function amux.app_api_stage_one_publisher_claim(uuid, text, integer),
  amux.app_api_stage_one_publisher_snapshot(uuid, uuid, bigint, uuid),
  amux.app_api_stage_one_publisher_prepare(uuid, uuid, bigint, uuid, text),
  amux.app_api_stage_one_publisher_renew(uuid, uuid, bigint, uuid, integer),
  amux.app_api_stage_one_publisher_finish(uuid, uuid, bigint, uuid, boolean, text, text)
from teamclu_stage_one_qa_publisher;
grant usage on schema teamclu_stage_one_qa to teamclu_stage_one_qa_publisher;
grant select on table teamclu_stage_one_qa.run_scope to teamclu_stage_one_qa_publisher;
grant execute on function teamclu_stage_one_qa.publisher_rpc(uuid, uuid, text, uuid, bigint, uuid, integer, text, boolean, text)
to teamclu_stage_one_qa_publisher;
commit;
