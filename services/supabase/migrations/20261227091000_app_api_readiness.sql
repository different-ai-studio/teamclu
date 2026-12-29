-- Compare the two independently enrolled roles in the normal finalize
-- transaction. Preserve the static contract when no roles have been imported.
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

-- Clear the binding only on invalidation. An ACK for the same deployment
-- sets both revisions and must keep the original immutable receipt pointer.
drop trigger if exists app_api_clear_signing_attempt on amux.app_api_signing_keys;
create trigger app_api_clear_signing_attempt before update of deployed_revision,deployed_app_revision
 on amux.app_api_signing_keys for each row
 when (new.deployed_attempt_id is not distinct from old.deployed_attempt_id
  and (new.deployed_revision is null or new.deployed_app_revision is null))
 execute function amux.app_api_clear_caller_deploy_attempt();

create or replace function amux.app_api_record_role_attempt() returns trigger
language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
 if new.caller_id is not null then
  update amux.app_api_enrollments set state='ready',attempt_id=new.attempt_id,error_code=null,
   version=version+1,updated_at=clock_timestamp()
  where environment_id=new.environment_id and app_id=new.app_id and team_id=new.team_id and role='caller'
   and state<>'suspended' and revision=new.caller_revision;
 end if;
 if new.signing_key_id is not null then
  update amux.app_api_enrollments set state='verifying',attempt_id=new.attempt_id,error_code=null,
   guard_status='unverified',thumbprint=coalesce(thumbprint,new.public_key_thumbprint),
   version=version+1,updated_at=clock_timestamp()
  where environment_id=new.environment_id and app_id=new.app_id and team_id=new.team_id and role='provider'
   and state<>'suspended' and revision=new.signing_key_revision;
 end if;
 return new;
end $$;
create or replace trigger app_api_record_role_attempt after insert on amux.app_api_stage_one_deploy_receipts
 for each row execute function amux.app_api_record_role_attempt();

-- Run before the stage-one invalidation hook. Removing the individual caller
-- first lets unrelated callers retain the same route through a redeployment.
create or replace function amux.app_api_reset_roles() returns trigger
language plpgsql security definer set search_path=pg_catalog,amux as $$
declare item amux.app_api_enrollments; moved boolean:=false;
begin
 if tg_op='UPDATE' then
  moved:=row(old.org_id,old.team_id) is distinct from row(new.org_id,new.team_id);
  if not moved and row(new.fc_status,new.fc_endpoint,new.deployed_revision,new.fc_function_name)
   is not distinct from row(old.fc_status,old.fc_endpoint,old.deployed_revision,old.fc_function_name) then return new; end if;
 end if;
 for item in select * from amux.app_api_enrollments where app_id=old.id order by environment_id,role loop
  if moved or tg_op='DELETE' or item.attempt_id is not null then
   perform amux.app_api_withdraw_role(item.environment_id,old.id,item.role,null);
   update amux.app_api_enrollments set attempt_id=null,guard_status='unverified',error_code=null,
    version=version+1,updated_at=clock_timestamp(),
    state=case when moved or state='suspended' then 'suspended' else 'waiting_deploy' end
    where reservation_id=item.reservation_id;
  end if;
 end loop;
 if tg_op='DELETE' then return old;end if;
 return new;
end $$;
create or replace trigger app_api_app_clear_roles after update on amux.apps
 for each row execute function amux.app_api_reset_roles();
create or replace trigger app_api_app_clear_roles_delete before delete on amux.apps
 for each row execute function amux.app_api_reset_roles();

create or replace function amux.app_api_readiness_candidates(p_environment_id uuid,p_app_allowlist uuid[],p_team_allowlist uuid[])
returns jsonb language sql stable security definer set search_path=pg_catalog,amux as $$
 select coalesce(jsonb_agg(jsonb_build_object('appId',r.app_id,'teamId',r.team_id,'keyId',k.key_id,
  'revision',r.revision,'publicKeyPem',k.public_key_pem,'attemptId',r.attempt_id,'version',r.version,
  'guardStatus',r.guard_status,'fcEndpoint',a.fc_endpoint,'appRevision',a.deployed_revision,'functionName',a.fc_function_name,
  'slug',a.slug,'appCode',a.app_code,'functionNamingMode',a.function_naming_mode,'infraProfile',a.infra_profile,
  'functionId',d.provider_function_id,'deployMarker',d.provider_deploy_marker,
  'artifactKind',d.artifact_kind,'artifactIdentity',d.artifact_identity,'fcRegion',a.fc_region) order by r.updated_at,r.app_id),'[]'::jsonb)
 from amux.app_api_enrollments r join amux.apps a on a.id=r.app_id and a.team_id=r.team_id
 join amux.app_api_signing_keys k on k.app_id=r.app_id and k.team_id=r.team_id and k.environment_id=r.environment_id
 left join amux.app_api_stage_one_deploy_receipts d on d.attempt_id=r.attempt_id and d.app_id=r.app_id
  and d.environment_id=r.environment_id and d.team_id=r.team_id and d.signing_key_id=k.key_id and d.signing_key_revision=k.revision
 where (r.attempt_id is null or d.attempt_id is not null) and r.environment_id=$1 and r.role='provider' and r.state in ('waiting_projection','verifying')
  and ($2 is null or r.app_id=any($2)) and amux.app_api_registry_allowed($1,a.id,$3)
  and a.deploy_token is null and a.undeploy_operation is null;
$$;

create or replace function amux.app_api_confirm_provider_ready(
 p_environment_id uuid,p_app_id uuid,p_team_id uuid,p_key_id text,p_revision integer,p_thumbprint text,
 p_attempt_id uuid,p_version integer,p_guard_status text,p_error_code text,p_fc_endpoint text,p_app_revision text,p_function_name text)
returns boolean language plpgsql security definer set search_path=pg_catalog,amux as $$
declare a amux.apps; r amux.app_api_enrollments; k amux.app_api_signing_keys; next_state text;
begin
 if p_guard_status is null or p_guard_status not in ('unverified','probe_passed','risk_accepted')
  or p_error_code not in ('projection_pending','projection_timeout','origin_unreachable','guard_unverified','key_mismatch') then
  return false;
 end if;
 select * into a from amux.apps where id=p_app_id and team_id=p_team_id for update;
 if not found or a.deploy_token is not null or a.undeploy_operation is not null
  or not amux.app_api_registry_allowed(p_environment_id,a.id,array[p_team_id]) then return false;end if;
 perform 1 from amux.app_api_environments where id=p_environment_id for update;
 select * into r from amux.app_api_enrollments where environment_id=p_environment_id and app_id=a.id
  and role='provider' and team_id=a.team_id and revision=p_revision and attempt_id is not distinct from p_attempt_id for update;
 if not found or r.version is distinct from p_version or r.state not in ('waiting_projection','verifying','ready')
  or (p_guard_status='risk_accepted' and r.guard_status<>'risk_accepted') then return false;end if;
 select * into k from amux.app_api_signing_keys where environment_id=p_environment_id and app_id=a.id
  and team_id=a.team_id and key_id=p_key_id and revision=r.revision for update;
 if not found or p_key_id<>a.id::text||'-v1' or k.deployed_attempt_id is distinct from p_attempt_id then return false;end if;
 if p_attempt_id is not null and (a.fc_status is distinct from 'live'
  or row(a.fc_endpoint,a.deployed_revision,a.fc_function_name) is distinct from row(p_fc_endpoint,p_app_revision,p_function_name)
  or not exists(select from amux.app_api_stage_one_deploy_receipts d where d.attempt_id=p_attempt_id
   and d.app_id=a.id and d.environment_id=r.environment_id and d.team_id=a.team_id and d.app_revision=a.deployed_revision
   and d.function_name=a.fc_function_name and d.signing_key_id=k.key_id and d.signing_key_revision=k.revision
   and d.public_key_thumbprint=r.thumbprint)) then return false;end if;
 if p_error_code is null and (p_thumbprint is null or (r.thumbprint is not null and r.thumbprint<>p_thumbprint)) then return false;end if;
 if r.state='ready' then return p_error_code is null and p_guard_status=r.guard_status;end if;
 if p_error_code is not null then
  if p_error_code='projection_pending' and r.updated_at<=clock_timestamp()-interval '180 seconds' then
   p_error_code:='projection_timeout';
  end if;
  update amux.app_api_enrollments set error_code=p_error_code,
   state=case when p_error_code in ('projection_pending','origin_unreachable') then state else 'failed' end,
   version=version+1,updated_at=case when p_error_code='projection_pending' then updated_at else clock_timestamp() end
   where reservation_id=r.reservation_id and error_code is distinct from p_error_code;
  return true;
 elsif p_attempt_id is null then
  next_state:='waiting_deploy';
 else
  if p_guard_status='unverified' then return false;end if;
  update amux.app_api_signing_keys set deployed_revision=k.revision,deployed_app_revision=a.deployed_revision
   where environment_id=p_environment_id and app_id=a.id;
  next_state:='ready';
  perform amux.app_api_enqueue(p_environment_id,a.id,gen_random_uuid()::text);
 end if;
 update amux.app_api_enrollments set state=next_state,thumbprint=p_thumbprint,error_code=null,version=version+1,
  guard_status=case when p_attempt_id is null then 'unverified' else p_guard_status end,updated_at=clock_timestamp()
  where reservation_id=r.reservation_id;
 return true;
end $$;

revoke all on function amux.app_api_record_role_attempt(),amux.app_api_reset_roles(),
 amux.app_api_readiness_candidates(uuid,uuid[],uuid[]),
 amux.app_api_confirm_provider_ready(uuid,uuid,uuid,text,integer,text,uuid,integer,text,text,text,text,text)
 from public,anon,authenticated,service_role;
grant execute on function amux.app_api_readiness_candidates(uuid,uuid[],uuid[]),
 amux.app_api_confirm_provider_ready(uuid,uuid,uuid,text,integer,text,uuid,integer,text,text,text,text,text)
 to service_role;

-- The link, not just apps.id, represents an installation. Retain the old
-- audit/receipts and key metadata but never inherit an ACK after relinking.
create or replace function amux.app_api_retire_installation(aid uuid,tid uuid)
returns void language plpgsql security definer set search_path=pg_catalog,amux as $$
declare eid uuid;
begin
 perform 1 from amux.apps where id=aid for update;
 if not found then return;end if;
 for eid in select e.id from amux.app_api_environments e where e.id in (
   select environment_id from amux.app_api_enrollments where app_id=aid and team_id=tid
   union select environment_id from amux.app_api_callers where app_id=aid and team_id=tid
   union select environment_id from amux.app_api_signing_keys where app_id=aid and team_id=tid
  ) order by e.id for update loop
  perform amux.app_api_withdraw_role(eid,aid,'caller',null);
  perform amux.app_api_withdraw_role(eid,aid,'provider',null);
  update amux.app_api_callers set deployed_revision=null,deployed_app_revision=null where environment_id=eid and app_id=aid;
  update amux.app_api_signing_keys set deployed_revision=null,deployed_app_revision=null where environment_id=eid and app_id=aid;
  delete from amux.app_api_enrollments where environment_id=eid and app_id=aid;
 end loop;
end $$;

create or replace function amux.app_api_retire_link() returns trigger
language plpgsql security definer set search_path=pg_catalog,amux as $$
declare aid uuid;
begin
 if tg_table_name='teams' then
  for aid in select app_id from amux.app_links where team_id=old.id order by app_id loop
   perform amux.app_api_retire_installation(aid,old.id);
  end loop;
 else
  if tg_op='DELETE' or row(old.team_id,old.app_id) is distinct from row(new.team_id,new.app_id) then
   perform amux.app_api_retire_installation(old.app_id,old.team_id);
  end if;
 end if;
 return null;
end $$;
create or replace trigger app_api_retire_link after delete or update of app_id,team_id on amux.app_links
 for each row execute function amux.app_api_retire_link();
create or replace trigger app_api_retire_team after update of oid on amux.teams
 for each row when (new.oid is distinct from old.oid) execute function amux.app_api_retire_link();
revoke all on function amux.app_api_retire_installation(uuid,uuid),amux.app_api_retire_link()
 from public,anon,authenticated,service_role;
