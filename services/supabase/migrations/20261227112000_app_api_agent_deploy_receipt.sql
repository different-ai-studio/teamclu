-- Preserve the existing finalize signature, grants and receipt checks.
-- Only this deployment transaction accepts a same-team active admin agent.
-- Catalog, approval and route administration keep the human-only fence.
create or replace function amux.app_api_stage_one_finalize_deploy(
  p_environment_id uuid, p_app_id uuid, p_user_id uuid, p_operation_id uuid, p_token text,
  p_function_name text, p_attempt_id uuid, p_build_revision text,
  p_caller jsonb, p_signing_key jsonb, p_evidence jsonb, p_deployment jsonb
)
returns jsonb language plpgsql security definer set search_path = pg_catalog, amux as $$
declare
  a amux.apps;
  o amux.app_lifecycle_operations;
  c amux.app_api_callers;
  k amux.app_api_signing_keys;
  ciphertext_hash text;
  app_revision text := p_deployment->>'deployed_revision';
  git_sha text := p_deployment->>'git_commit_sha';
begin
  select * into a from amux.apps where id = p_app_id for update;
  if a.id is null or a.fc_status is distinct from 'deploying' or p_token is null
    or a.deploy_token is distinct from p_token or p_attempt_id is null
    or a.deploy_attempt_id is distinct from p_attempt_id or p_function_name is null
    or a.fc_function_name is distinct from p_function_name then
    raise exception using errcode = 'PT409', message = 'app_api_deployment_attempt_mismatch';
  end if;
  select * into o from amux.app_lifecycle_operations where id = p_operation_id and app_id = a.id for update;
  if o.id is null or o.kind <> 'deploy' or o.status not in ('pending', 'running')
    or not o.in_flight or o.token is distinct from p_token then
    raise exception using errcode = 'PT409', message = 'app_api_deployment_attempt_mismatch';
  end if;
  if amux.app_api_actor(a.team_id, p_user_id, 'agent') is not null then
    -- Lock the agent's own app permission witnesses, including any explicit
    -- delegation. An active owner alone does not grant deployment permission.
    perform amux.app_api_lock_admin_witnesses(a.id, p_user_id);
  else
    perform amux.app_api_stage_one_lock_admin(a.id, p_user_id);
  end if;
  if app_revision is distinct from p_build_revision or app_revision is null
    or app_revision !~ '^([a-f0-9]{40}|sha256:[a-f0-9]{64})$'
    or (app_revision like 'sha256:%' and git_sha is not null)
    or (app_revision not like 'sha256:%' and git_sha is distinct from app_revision) then
    raise exception using errcode = 'PT409', message = 'app_api_deployment_revision_mismatch';
  end if;
  if p_evidence->>'artifactKind' = 'fc-zip-checksum' and
    o.snapshot->>'archiveAttemptId' is distinct from p_attempt_id::text then
    raise exception using errcode = 'PT409', message = 'app_api_deployment_archive_mismatch';
  end if;

  -- The App update invokes the normal invalidation trigger, which can touch
  -- other environments. Acquire those locks in its order before any writes.
  perform 1 from amux.app_api_environments e where e.id in (
    select p_environment_id
    union select environment_id from amux.app_api_callers where app_id = a.id
    union select environment_id from amux.app_api_signing_keys where app_id = a.id
    union select environment_id from amux.app_api_jobs where app_id = a.id
    union select r.environment_id from amux.app_api_stage_one_routes r where r.target_app_id = a.id
      or exists (select 1 from amux.app_api_stage_one_route_callers g where g.route_id = r.id and g.caller_app_id = a.id)
  ) order by e.id for update;
  if not exists (select 1 from amux.app_api_environments where id = p_environment_id) then
    raise exception using errcode = 'PT409', message = 'app_api_deployment_environment_mismatch';
  end if;

  select * into c from amux.app_api_callers where environment_id = p_environment_id and app_id = a.id and team_id = a.team_id
    and (not exists(select from amux.app_api_enrollments where environment_id=p_environment_id and app_id=a.id)
      or exists(select from amux.app_api_enrollments where environment_id=p_environment_id and app_id=a.id
        and role='caller' and state<>'suspended')) for update;
  select * into k from amux.app_api_signing_keys where environment_id = p_environment_id and app_id = a.id and team_id = a.team_id
    and (not exists(select from amux.app_api_enrollments where environment_id=p_environment_id and app_id=a.id)
      or exists(select from amux.app_api_enrollments where environment_id=p_environment_id and app_id=a.id
        and role='provider' and state<>'suspended')) for update;
  if c.id is not null then
    select encode(sha256(convert_to(s.ciphertext, 'UTF8')), 'hex') into ciphertext_hash
      from amux.app_secrets s where s.app_id = a.id and s.kind = c.secret_kind for share;
    if ciphertext_hash is null or ciphertext_hash is distinct from p_caller->>'ciphertextHash'
      or c.id::text is distinct from p_caller->>'id' or c.credential_revision::text is distinct from p_caller->>'revision'
      or c.username <> 'app-' || c.id::text then
      raise exception using errcode = 'PT409', message = 'app_api_deployment_caller_mismatch';
    end if;
  elsif p_caller is not null then
    raise exception using errcode = 'PT409', message = 'app_api_deployment_caller_mismatch';
  end if;
  if k.app_id is not null then
    if k.key_id is distinct from p_signing_key->>'keyId' or k.revision::text is distinct from p_signing_key->>'revision'
      or encode(sha256(convert_to(k.public_key_pem, 'UTF8')), 'hex') is distinct from p_signing_key->>'pemHash'
      or k.key_id <> a.id::text || '-v1' or p_signing_key->>'thumbprint' is null then
      raise exception using errcode = 'PT409', message = 'app_api_deployment_key_mismatch';
    end if;
  elsif p_signing_key is not null then
    raise exception using errcode = 'PT409', message = 'app_api_deployment_key_mismatch';
  end if;
  if (c.id is null and k.app_id is null) or nullif(btrim(p_deployment->>'fc_endpoint'), '') is null
    or app_revision is null or p_evidence is null
    or (p_deployment->>'runtime' = 'container') is distinct from (p_evidence->>'artifactKind' = 'image-sha256') then
    raise exception using errcode = 'PT409', message = 'app_api_deployment_evidence_missing';
  end if;

  -- Invalidation of old state, live App commit, receipt, caller ACK and
  -- lifecycle completion are one transaction. Only normal finalize fields
  -- may be assigned. The endpoint remains the existing public-proxy origin.
  update amux.apps set
    fc_status = 'live',
    uses_app_code_domain = (p_deployment->>'uses_app_code_domain')::boolean,
    fc_endpoint = p_deployment->>'fc_endpoint',
    deployed_revision = app_revision,
    git_commit_sha = git_sha,
    runtime = p_deployment->>'runtime',
    start_spec = p_deployment->'start_spec',
    artifact_verification = nullif(p_deployment->'artifact_verification', 'null'::jsonb),
    deployed_auth_mode = p_deployment->>'deployed_auth_mode',
    deployed_type = p_deployment->>'deployed_type',
    env_deployed_at = (p_deployment->>'env_deployed_at')::timestamptz,
    org_id = coalesce((p_deployment->>'org_id')::uuid, a.org_id),
    provision_error = null,
    deploy_token = null,
    deploy_use_app_code_domain = null,
    deploy_started_at = null,
    updated_at = clock_timestamp()
    where id = a.id returning * into a;
  if a.deployed_revision is distinct from app_revision then
    raise exception using errcode = 'PT409', message = 'app_api_deployment_revision_mismatch';
  end if;

  insert into amux.app_api_stage_one_deploy_receipts (
    operation_id, attempt_id, environment_id, app_id, team_id, app_revision, build_revision,
    function_name, provider_function_id, provider_deploy_marker, artifact_kind, artifact_identity,
    caller_id, caller_revision, caller_ciphertext_hash, signing_key_id, signing_key_revision, public_key_thumbprint
  ) values (
    o.id, p_attempt_id, p_environment_id, a.id, a.team_id, app_revision, p_build_revision,
    a.fc_function_name, p_evidence->>'functionId', p_evidence->>'deployMarker', p_evidence->>'artifactKind', p_evidence->>'artifactIdentity',
    c.id, c.credential_revision, ciphertext_hash, k.key_id, k.revision, p_signing_key->>'thumbprint'
  );
  if c.id is not null then
    update amux.app_api_callers set deployed_revision = c.credential_revision, deployed_app_revision = app_revision,
      deployed_attempt_id = p_attempt_id where id = c.id;
    insert into amux.app_api_audit_events(environment_id, app_id, team_id, event_code, generation)
      select id, a.id, a.team_id, 'CALLER_DEPLOYED', generation from amux.app_api_environments where id = p_environment_id;
  end if;
  -- Public JWKS in the process env does not prove a protected RS256 private
  -- entry. Provider signing-key readiness remains governed independently.
  perform amux.finish_app_lifecycle(o.id, p_token);
  return to_jsonb(a);
end $$;
