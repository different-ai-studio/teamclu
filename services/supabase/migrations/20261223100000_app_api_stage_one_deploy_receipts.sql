-- Function configuration receipts from the normal authenticated App finalize.
-- Both deployment IDs are local, unique attempt fences. No credential plaintext,
-- ciphertext, private key, provider env, or signed artifact URL is retained.
create table amux.app_api_stage_one_deploy_receipts (
  operation_id uuid primary key,
  attempt_id uuid not null unique,
  environment_id uuid not null references amux.app_api_environments(id),
  app_id uuid not null,
  team_id uuid not null,
  app_revision text not null check (app_revision ~ '^([a-f0-9]{40}|sha256:[a-f0-9]{64})$'),
  build_revision text not null check (build_revision ~ '^([a-f0-9]{40}|sha256:[a-f0-9]{64})$'),
  function_name text not null,
  provider_function_id text not null check (provider_function_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  provider_deploy_marker text not null unique check (provider_deploy_marker ~ '^[a-f0-9]{32}$'),
  artifact_kind text not null,
  artifact_identity text not null,
  caller_id uuid,
  caller_revision integer check (caller_revision = 1),
  caller_ciphertext_hash text check (caller_ciphertext_hash ~ '^[a-f0-9]{64}$'),
  signing_key_id text,
  signing_key_revision integer check (signing_key_revision = 1),
  public_key_thumbprint text check (public_key_thumbprint ~ '^[A-Za-z0-9_-]{43}$'),
  verified_at timestamptz not null default clock_timestamp(),
  foreign key (app_id, team_id) references amux.apps(id, team_id) on delete cascade,
  check ((artifact_kind = 'fc-zip-checksum' and artifact_identity ~ '^[0-9]{1,20}$')
    or (artifact_kind = 'image-sha256' and artifact_identity ~ '^[a-f0-9]{64}$')),
  check ((caller_id is null) = (caller_revision is null)
    and (caller_id is null) = (caller_ciphertext_hash is null)),
  check ((signing_key_id is null) = (signing_key_revision is null)
    and (signing_key_id is null) = (public_key_thumbprint is null)),
  check (caller_id is not null or signing_key_id is not null)
);
create index app_api_stage_one_deploy_receipts_scope
  on amux.app_api_stage_one_deploy_receipts(environment_id, app_id);
alter table amux.app_api_stage_one_deploy_receipts enable row level security;
revoke all on amux.app_api_stage_one_deploy_receipts from public, anon, authenticated, service_role;
grant select on amux.app_api_stage_one_deploy_receipts to service_role;

-- A reservation on apps.deploy_attempt_id is mutable before a deployment.
-- Only a verified commit can point an active caller ACK at its live receipt.
alter table amux.app_api_callers add column deployed_attempt_id uuid
  check (deployed_attempt_id is null or deployed_revision is not null);

create function amux.app_api_clear_caller_deploy_attempt() returns trigger
language plpgsql set search_path = pg_catalog, amux as $$
begin
  if new.deployed_revision is null or new.deployed_app_revision is null then
    new.deployed_attempt_id := null;
  end if;
  return new;
end $$;
revoke all on function amux.app_api_clear_caller_deploy_attempt() from public, anon, authenticated, service_role;
create trigger app_api_clear_caller_deploy_attempt before update of deployed_revision, deployed_app_revision
  on amux.app_api_callers for each row execute function amux.app_api_clear_caller_deploy_attempt();

-- Read both independently enrolled roles in one snapshot. Only FC can consume
-- this projection. The final write rechecks the exact rows that were opened.
create function amux.app_api_stage_one_deploy_enrollment(p_environment_id uuid, p_app_id uuid)
returns jsonb language sql stable security definer set search_path = pg_catalog, amux as $$
  select jsonb_build_object(
    'caller', case when c.id is not null then jsonb_build_object(
      'id', c.id, 'revision', c.credential_revision, 'username', c.username,
      'secretKind', c.secret_kind, 'ciphertext', case when length(s.ciphertext) <= 1500 then s.ciphertext end
    ) end,
    'signingKey', case when k.app_id is not null then jsonb_build_object(
      'appId', k.app_id, 'teamId', k.team_id, 'keyId', k.key_id, 'revision', k.revision,
      'publicKeyPem', case when length(k.public_key_pem) <= 4096 then k.public_key_pem end
    ) end
  )
  from amux.apps a
  join amux.app_api_environments e on e.id = p_environment_id
  left join amux.app_api_callers c on c.environment_id = e.id and c.app_id = a.id and c.team_id = a.team_id
  left join amux.app_secrets s on s.app_id = c.app_id and s.kind = c.secret_kind
  left join amux.app_api_signing_keys k on k.environment_id = e.id and k.app_id = a.id and k.team_id = a.team_id
  where a.id = p_app_id;
$$;

create function amux.app_api_stage_one_finalize_deploy(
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
  perform amux.app_api_stage_one_lock_admin(a.id, p_user_id);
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

  select * into c from amux.app_api_callers where environment_id = p_environment_id and app_id = a.id and team_id = a.team_id for update;
  select * into k from amux.app_api_signing_keys where environment_id = p_environment_id and app_id = a.id and team_id = a.team_id for update;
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

revoke all on function amux.app_api_stage_one_deploy_enrollment(uuid, uuid),
  amux.app_api_stage_one_finalize_deploy(uuid, uuid, uuid, uuid, text, text, uuid, text, jsonb, jsonb, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function amux.app_api_stage_one_deploy_enrollment(uuid, uuid),
  amux.app_api_stage_one_finalize_deploy(uuid, uuid, uuid, uuid, text, text, uuid, text, jsonb, jsonb, jsonb, jsonb)
  to service_role;

-- The old revision-only helper has no production caller. The normal deploy
-- now owns caller ACKs, including redeploys of the same git commit.
revoke execute on function amux.app_api_ack_caller_deploy(uuid, uuid, integer, text) from service_role;


-- A v1 ACK and source revision alone do not identify the deployed credential.
create or replace function amux.app_api_stage_one_publisher_source(p_environment_id uuid,p_generation bigint)
returns jsonb language sql stable security definer set search_path=pg_catalog,amux as $$
  -- Lifecycle and route edits serialize on the environment. Non-locking App
  -- reads here avoid reversing their App-before-environment lock order. All
  -- grants, live deploy receipts and exact secret rows use one MVCC snapshot.
  with eligible_targets as (
    select r.id,r.team_id,r.target_app_id,b.fc_endpoint,r.method,r.path,k.key_id,k.public_key_pem,k.revision
    from amux.app_api_stage_one_routes r
    join amux.apps b on b.id=r.target_app_id and b.team_id=r.team_id
    join amux.app_api_signing_keys k on k.environment_id=r.environment_id and k.app_id=b.id and k.team_id=b.team_id
    where r.environment_id=p_environment_id and r.enabled and r.desired_generation<=p_generation
      and b.fc_status='live' and nullif(btrim(b.fc_endpoint),'') is not null and nullif(btrim(b.deployed_revision),'') is not null
      and k.deployed_app_revision=b.deployed_revision and k.revision=1 and k.deployed_revision=k.revision
      and k.key_id=b.id::text||'-v1' and length(k.public_key_pem)<=4096
  ), grants as (
    select tgt.id as route_id, c.id, c.environment_id, c.team_id, c.app_id, c.username, c.credential_revision, c.secret_kind,
      s.ciphertext
    from eligible_targets tgt
    join amux.app_api_stage_one_route_callers g on g.route_id=tgt.id and g.team_id=tgt.team_id
    join amux.apps a on a.id=g.caller_app_id and a.team_id=g.team_id
    join amux.app_api_callers c on c.environment_id=p_environment_id and c.app_id=a.id and c.team_id=a.team_id
    join amux.app_secrets s on s.app_id=a.id and s.kind=c.secret_kind
    join amux.app_api_stage_one_deploy_receipts d
      on d.attempt_id=c.deployed_attempt_id and d.environment_id=c.environment_id and d.app_id=a.id and d.team_id=a.team_id
      and d.app_revision=a.deployed_revision and d.function_name=a.fc_function_name
      and d.caller_id=c.id and d.caller_revision=c.credential_revision
      and d.caller_ciphertext_hash=case when length(s.ciphertext)<=1500 then encode(sha256(convert_to(s.ciphertext,'UTF8')),'hex') end
    where a.fc_status='live' and nullif(btrim(a.fc_endpoint),'') is not null and nullif(btrim(a.deployed_revision),'') is not null
      and c.deployed_app_revision=a.deployed_revision and c.credential_revision=1 and c.deployed_revision=c.credential_revision
      and c.username='app-'||c.id::text
      and c.secret_kind='app_api_caller:'||p_environment_id::text||':'||a.id::text||':v1'
  )
  select jsonb_build_object(
    'routes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'teamId',t.team_id,'targetAppId',t.target_app_id,'fcEndpoint',t.fc_endpoint,'method',t.method,'path',t.path,
        'keyId',t.key_id,'publicKeyPem',t.public_key_pem,'keyRevision',t.revision,'callerAppIds',g.callers
      ) order by t.team_id,t.target_app_id,t.method,t.path)
      from eligible_targets t
      join (select route_id,jsonb_agg(app_id order by app_id) callers from grants group by route_id) g on g.route_id=t.id
    ),'[]'::jsonb),
    'callers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id',g.id,'environmentId',g.environment_id,'teamId',g.team_id,'appId',g.app_id,'username',g.username,
        'credentialRevision',g.credential_revision,'secretKind',g.secret_kind,'ciphertext',g.ciphertext
      ) order by g.app_id)
      from (select distinct on (app_id) * from grants order by app_id,route_id) g
    ),'[]'::jsonb)
  );
$$;

-- The archive manifest uses existing lifecycle snapshots, including failed
-- attempts and those initiated while the App had neither Stage 1 role.
create index app_lifecycle_staged_archive_manifest
  on amux.app_lifecycle_operations(app_id, id)
  where kind = 'deploy' and (snapshot->>'archiveAttemptId') is not null;
