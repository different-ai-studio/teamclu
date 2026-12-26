-- Run as the Job database owner after the Stage 1 migrations and bounded
-- publisher bootstrap, with only the two QA App rows and the one enrolled role
-- for each App. Seed each App directly with fc_status = deploying and no
-- reservation or deployment metadata. Set first_generation to the seed generation
-- plus three (two native finalizations, then the first management write). Provision teamclu_stage_one_qa_receipts as a dedicated SCRAM
-- LOGIN with VALID UNTIL equal to run_scope.cutoff and no role memberships.
\set ON_ERROR_STOP on
begin;

create table teamclu_stage_one_qa.receipt_scope (
  app_id uuid primary key references amux.apps(id),
  operation_id uuid unique not null,
  attempt_id uuid unique not null,
  admin_user_id uuid not null,
  proof_digest text check (proof_digest ~ '^[a-f0-9]{64}$'),
  readiness_confirmed boolean not null default false
);

insert into teamclu_stage_one_qa.receipt_scope (app_id, operation_id, attempt_id, admin_user_id)
values
  ('2599f935-4f70-4090-9a2a-71fa42362699', :'caller_operation_id', :'caller_attempt_id', :'admin_user_id'),
  ('3bfbd199-a447-4f56-888a-b5b838211225', :'target_operation_id', :'target_attempt_id', :'admin_user_id');

do $$
begin
  if not exists (
    select from teamclu_stage_one_qa.run_scope s
    join pg_catalog.pg_roles r on r.rolname = 'teamclu_stage_one_qa_receipts'
    where current_database() = 'teamclu_stage_one_qa_' || replace(s.environment_id::text, '-', '')
      and inet_server_addr() = '127.0.0.1'::inet
      and s.environment_id <> '0f2f0e5b-119d-4507-bc38-d73374e95f30'
      and s.run_id not in (s.environment_id, '0f2f0e5b-119d-4507-bc38-d73374e95f30')
      and s.caller_app_id = '2599f935-4f70-4090-9a2a-71fa42362699'
      and s.target_app_id = '3bfbd199-a447-4f56-888a-b5b838211225'
      and r.rolcanlogin and r.rolvaliduntil = s.cutoff
      and not (r.rolsuper or r.rolcreatedb or r.rolcreaterole or r.rolreplication or r.rolbypassrls)
      and not exists (select from pg_catalog.pg_auth_members m where m.member = r.oid)
      and not has_database_privilege(r.oid, current_database(), 'CREATE')
      and s.cutoff > clock_timestamp() and s.cutoff <= clock_timestamp() + interval '12 minutes'
      and (select count(*) from amux.app_api_environments) = 1
      and exists (select from amux.app_api_environments e where e.id = s.environment_id
        and e.generation = s.first_generation - 3 and not e.stage_one_publisher_managed)
      and (select count(*) from amux.apps) = 2
      and (select count(*) from amux.apps a join teamclu_stage_one_qa.receipt_scope w on w.app_id = a.id
        where a.team_id = 'eda949d5-c0c8-42e5-a9d3-ffe07e02f8c9'
          and a.fc_status = 'deploying' and a.fc_endpoint is null
          and a.deploy_token is null and a.deploy_attempt_id is null and a.deployed_revision is null) = 2
      and (select count(*) from amux.app_api_callers) = 1
      and exists (select from amux.app_api_callers c where c.environment_id = s.environment_id
        and c.app_id = s.caller_app_id and c.deployed_revision is null and c.deployed_attempt_id is null)
      and (select count(*) from amux.app_api_signing_keys) = 1
      and exists (select from amux.app_api_signing_keys k where k.environment_id = s.environment_id
        and k.app_id = s.target_app_id and k.deployed_revision is null)
      and not exists (select from amux.app_api_stage_one_deploy_receipts)
      and not exists (select from amux.app_lifecycle_operations)
      and not exists (select from amux.app_api_gateway_releases)
      and not exists (select from amux.app_api_jobs)
      and not exists (select from amux.app_api_stage_one_routes)
  ) then
    raise exception 'invalid isolated deployment receipt database seed';
  end if;
end $$;

create function teamclu_stage_one_qa.receipt_rpc(p_action text, p_receipt jsonb, p_digest text, p_binding jsonb)
returns jsonb language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  s teamclu_stage_one_qa.run_scope;
  w teamclu_stage_one_qa.receipt_scope;
  a amux.apps;
  d amux.app_api_stage_one_deploy_receipts;
  k amux.app_api_signing_keys;
  local_token text;
  response jsonb;
  app_revision text := p_receipt->>'appRevision';
  function_name text := p_receipt->>'functionName';
  endpoint text := p_receipt->>'fcEndpoint';
  qa_team_id constant uuid := 'eda949d5-c0c8-42e5-a9d3-ffe07e02f8c9';
begin
  select * into s from teamclu_stage_one_qa.run_scope scope
  where scope.environment_id::text = p_receipt->>'environmentId' and scope.run_id::text = p_receipt->>'runId';

  if not found or session_user <> 'teamclu_stage_one_qa_receipts'
    or current_database() <> 'teamclu_stage_one_qa_' || replace(s.environment_id::text, '-', '')
    or inet_server_addr() is distinct from '127.0.0.1'::inet or s.cutoff <= clock_timestamp()
    or s.cutoff is distinct from (p_receipt->>'expiresAt')::timestamptz
    or p_receipt->>'sharedEnvironmentId' is distinct from '0f2f0e5b-119d-4507-bc38-d73374e95f30'
    or s.environment_id = '0f2f0e5b-119d-4507-bc38-d73374e95f30'
    or s.run_id in (s.environment_id, '0f2f0e5b-119d-4507-bc38-d73374e95f30')
    or (select count(*) from amux.app_api_environments) <> 1
    or (select count(*) from amux.apps) <> 2
    or p_receipt->>'teamId' is distinct from qa_team_id::text
    or p_digest is null or p_digest !~ '^[a-f0-9]{64}$'
  then raise exception using errcode = 'PQA02', message = 'isolated deployment receipt rejected'; end if;

  -- Match the native App-before-operation/admin/environment lock order.
  -- The App lock also serializes first consumption and exact replays.
  select * into a from amux.apps where id::text = p_receipt->>'appId' and apps.team_id = qa_team_id for update;
  select * into w from teamclu_stage_one_qa.receipt_scope scope where scope.app_id = a.id
    and scope.operation_id::text = p_receipt->>'operationId' and scope.attempt_id::text = p_receipt->>'attemptId';
  if not found or a.id not in (s.caller_app_id, s.target_app_id) or s.cutoff <= clock_timestamp()
    or (w.proof_digest is not null and w.proof_digest is distinct from p_digest)
  then raise exception using errcode = 'PQA02', message = 'isolated deployment receipt rejected'; end if;

  if p_action = 'enrollment' then
    return amux.app_api_stage_one_deploy_enrollment(s.environment_id, a.id);
  end if;

  response := jsonb_build_object('appId', a.id, 'operationId', w.operation_id,
    'attemptId', w.attempt_id, 'appRevision', app_revision);

  if w.proof_digest is not null then
    select * into d from amux.app_api_stage_one_deploy_receipts
      where operation_id = w.operation_id and attempt_id = w.attempt_id and environment_id = s.environment_id
        and app_id = a.id and app_api_stage_one_deploy_receipts.team_id = qa_team_id;
    if not found or d.app_revision is distinct from app_revision or a.fc_status is distinct from 'live'
      or a.deployed_revision is distinct from d.app_revision or a.deploy_attempt_id is distinct from d.attempt_id
      or a.fc_function_name is distinct from d.function_name or a.fc_endpoint is distinct from endpoint
      or d.provider_function_id is distinct from (p_receipt->'evidence'->>'functionId')
      or d.provider_deploy_marker is distinct from (p_receipt->'evidence'->>'deployMarker')
    then raise exception using errcode = 'PQA02', message = 'isolated deployment receipt rejected'; end if;
    if p_action = 'finalize' then return response; end if;
    if a.id is distinct from s.target_app_id then
      raise exception using errcode = 'PQA02', message = 'isolated deployment receipt rejected';
    end if;
    if p_action = 'readiness' then
      if not exists (select from teamclu_stage_one_qa.receipt_scope
        where app_id = s.caller_app_id and proof_digest is not null)
      then raise exception using errcode = 'PQA02', message = 'isolated deployment receipt rejected'; end if;
      return jsonb_build_object('confirmed', w.readiness_confirmed);
    end if;
    if p_action = 'ack' then
      perform 1 from amux.app_lifecycle_operations o
        where o.id = w.operation_id and o.app_id = a.id and o.status = 'succeeded' and not o.in_flight for update;
      if not found then raise exception using errcode = 'PQA02', message = 'isolated deployment receipt rejected'; end if;
      perform amux.app_api_stage_one_lock_admin(a.id, w.admin_user_id);
      perform 1 from amux.app_api_environments e where e.id = s.environment_id for update;
      select * into k from amux.app_api_signing_keys
        where environment_id = s.environment_id and app_id = a.id for update;
      if not found or k.key_id is distinct from d.signing_key_id or k.revision is distinct from d.signing_key_revision
        or d.public_key_thumbprint is distinct from p_receipt->'signingKey'->>'thumbprint'
        or encode(sha256(convert_to(k.public_key_pem, 'UTF8')), 'hex') is distinct from p_binding->>'pemHash'
        or not exists (select from teamclu_stage_one_qa.receipt_scope
          where app_id = s.caller_app_id and proof_digest is not null)
        or s.cutoff <= clock_timestamp()
      then raise exception using errcode = 'PQA02', message = 'isolated deployment receipt rejected'; end if;
      if w.readiness_confirmed then return response; end if;
      update amux.app_api_signing_keys set deployed_revision = k.revision, deployed_app_revision = d.app_revision
        where environment_id = s.environment_id and app_id = a.id;
      update teamclu_stage_one_qa.receipt_scope set readiness_confirmed = true where app_id = a.id;
      if s.cutoff <= clock_timestamp() then
        raise exception using errcode = 'PQA02', message = 'isolated deployment receipt rejected';
      end if;
      return response;
    end if;
  elsif p_action = 'finalize' then
    if a.fc_status is distinct from 'deploying' or a.fc_endpoint is not null or a.deploy_token is not null
      or a.deploy_attempt_id is not null or a.deployed_revision is not null
      or (a.fc_function_name is not null and a.fc_function_name is distinct from function_name)
      or exists (select from amux.app_lifecycle_operations o where o.app_id = a.id)
    then raise exception using errcode = 'PQA02', message = 'isolated deployment receipt rejected'; end if;
    local_token := gen_random_uuid()::text || gen_random_uuid()::text;
    update amux.apps set deploy_token = local_token,
      deploy_attempt_id = w.attempt_id, fc_function_name = function_name, deploy_started_at = clock_timestamp()
      where id = a.id;
    insert into amux.app_lifecycle_operations (id, app_id, kind, status, token, snapshot, in_flight)
      values (w.operation_id, a.id, 'deploy', 'running', local_token,
        jsonb_build_object('archiveAttemptId', w.attempt_id), true);
    perform amux.app_api_stage_one_finalize_deploy(s.environment_id, a.id, w.admin_user_id,
      w.operation_id, local_token, function_name, w.attempt_id, p_receipt->>'buildRevision',
      nullif(p_binding->'caller', 'null'::jsonb), nullif(p_binding->'signingKey', 'null'::jsonb),
      p_receipt->'evidence', jsonb_build_object(
        'deployed_revision', app_revision,
        'git_commit_sha', case when app_revision not like 'sha256:%' then app_revision end,
        'fc_endpoint', endpoint, 'uses_app_code_domain', false,
        'runtime', case when p_receipt->'evidence'->>'artifactKind' = 'image-sha256' then 'container' else 'node' end
      ));
    -- Provider reservations never cross into the Job. Remove the local token
    -- after the native lifecycle transaction consumes it.
    update amux.app_lifecycle_operations set token = null where id = w.operation_id;
    update teamclu_stage_one_qa.receipt_scope set proof_digest = p_digest where app_id = a.id;
    if s.cutoff <= clock_timestamp() then
      raise exception using errcode = 'PQA02', message = 'isolated deployment receipt rejected';
    end if;
    return response;
  end if;
  raise exception using errcode = 'PQA02', message = 'isolated deployment receipt rejected';
end $$;

revoke all on table teamclu_stage_one_qa.receipt_scope from public;
revoke all on function teamclu_stage_one_qa.receipt_rpc(text, jsonb, text, jsonb) from public;
revoke all on schema amux from teamclu_stage_one_qa_receipts;
grant usage on schema teamclu_stage_one_qa to teamclu_stage_one_qa_receipts;
grant select (environment_id, run_id, caller_app_id, target_app_id, cutoff)
  on teamclu_stage_one_qa.run_scope to teamclu_stage_one_qa_receipts;
grant select (app_id, operation_id, attempt_id) on teamclu_stage_one_qa.receipt_scope to teamclu_stage_one_qa_receipts;
grant execute on function teamclu_stage_one_qa.receipt_rpc(text, jsonb, text, jsonb) to teamclu_stage_one_qa_receipts;
commit;
