-- All readers use the same reference check. A missing or mismatched
-- secret must abort projection, never produce an apparently empty grant.
create function amux.app_api_bound_secret(c amux.app_api_callers)
returns amux.app_secrets language plpgsql stable strict set search_path=pg_catalog,amux as $$
declare s amux.app_secrets; enabled_v2 boolean; fixed uuid;
begin
 select enabled into strict enabled_v2 from amux.app_secret_mode where singleton;
 fixed:=amux.initial_app_environment(c.app_id);
 if c.secret_id is not null then
  select * into s from amux.app_secrets where id=c.secret_id;
 elsif not enabled_v2 then
  -- Legacy PK still guarantees uniqueness. Never retry by kind on a bad ID.
  select * into strict s from amux.app_secrets where app_id=c.app_id and kind=c.secret_kind;
 end if;
 if s.id is null or s.revoked_at is not null or s.credential_revision<>c.credential_revision
    or s.app_id<>c.app_id or s.kind<>c.secret_kind
    or s.kind<>'app_api_caller:'||c.environment_id::text||':'||c.app_id::text||':v1'
    or s.app_environment_id is distinct from c.app_environment_id
    or (c.app_environment_id is not null and c.app_environment_id is distinct from fixed)
    or (enabled_v2 and c.app_environment_id is null)
    or (not enabled_v2 and s.encryption_version<>1) then
  raise exception 'caller_secret_mismatch' using errcode='23514';
 end if;
 return s;
end $$;

CREATE OR REPLACE FUNCTION amux.app_api_issue_caller(p_v2 boolean, p_app_environment_id uuid, p_secret_id uuid, p_environment_id uuid, p_app_id uuid, p_idempotency_key text, p_ciphertext text)
 RETURNS amux.app_api_callers
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'amux'
AS $function$
declare e amux.app_api_environments; a amux.apps; c amux.app_api_callers; i amux.app_api_idempotency; cid uuid; sk text;
begin
 select * into a from amux.apps where id=p_app_id for update;
 select * into e from amux.app_api_environments where id=p_environment_id for update;
 if a.id is null or e.id is null then raise exception 'app scope mismatch'; end if;
 if (select enabled from amux.app_secret_mode where singleton for share) is distinct from p_v2 then
  raise exception 'legacy_caller_disabled' using errcode='23514';
 end if;
 if p_v2 and (p_app_environment_id is null or p_secret_id is null
     or p_app_environment_id is distinct from amux.initial_app_environment(a.id)) then
  raise exception 'caller_environment_mismatch' using errcode='23514';
 end if;
 select * into i from amux.app_api_idempotency where environment_id=e.id and operation='ensure_caller' and key=p_idempotency_key;
 if found and i.payload<>jsonb_build_object('app_id',p_app_id) then raise exception 'idempotency payload mismatch'; end if;
 select * into c from amux.app_api_callers where environment_id=e.id and app_id=a.id for update;
 if i.result_id is not null and (c.id is null or c.id<>i.result_id) then raise exception 'idempotency result missing'; end if;
 if c.id is null then
  if p_ciphertext is null or length(p_ciphertext)=0 then raise exception 'ciphertext required'; end if;
  cid:=gen_random_uuid(); sk:='app_api_caller:'||e.id::text||':'||a.id::text||':v1';
  -- Never overwrite an existing secret, even when metadata was removed separately.
  if p_v2 then
   insert into amux.app_secrets(id,app_id,app_environment_id,kind,ciphertext,encryption_version)
    values(p_secret_id,a.id,p_app_environment_id,sk,p_ciphertext,2);
  else
   insert into amux.app_secrets(app_id,kind,ciphertext) values(a.id,sk,p_ciphertext);
  end if;
  insert into amux.app_api_callers(id,environment_id,team_id,app_id,username,secret_kind,secret_id,app_environment_id)
   values(cid,e.id,a.team_id,a.id,'app-'||cid::text,sk,p_secret_id,p_app_environment_id) returning * into c;
  insert into amux.app_api_audit_events(environment_id,app_id,team_id,event_code,generation) values(e.id,a.id,a.team_id,'CALLER_CREATED',e.generation);
 end if;
 perform amux.app_api_bound_secret(c);
 insert into amux.app_api_idempotency values(e.id,'ensure_caller',p_idempotency_key,a.id,jsonb_build_object('app_id',a.id),c.id) on conflict do nothing;
 return c;
end $function$;

create or replace function amux.app_api_ensure_caller(
 p_environment_id uuid,p_app_id uuid,p_idempotency_key text,p_ciphertext text)
returns amux.app_api_callers language sql security definer set search_path=pg_catalog,amux as $$
 select amux.app_api_issue_caller(false,null,null,$1,$2,$3,$4)
$$;

create function amux.app_api_ensure_caller_v2(
 p_environment_id uuid,p_app_id uuid,p_app_environment_id uuid,p_idempotency_key text,p_secret_id uuid,p_ciphertext text)
returns amux.app_api_callers language sql security definer set search_path=pg_catalog,amux as $$
 select amux.app_api_issue_caller(true,$3,$5,$1,$2,$4,$6)
$$;

-- Keep the existing enrollment, route and approval signatures. A V2 candidate
-- travels in their opaque text field, never in the business input or receipt.
create function amux.app_api_accept_candidate(gateway uuid,app uuid,k text,candidate text)
returns amux.app_api_callers language plpgsql set search_path=pg_catalog,amux as $$
declare payload jsonb;
begin
 if left(candidate,3)='v2:' then
  payload:=substring(candidate from 4)::jsonb;
  return amux.app_api_ensure_caller_v2(gateway,app,(payload->>'appEnvironmentId')::uuid,k,
    (payload->>'secretId')::uuid,payload->>'ciphertext');
 end if;
 return amux.app_api_ensure_caller(gateway,app,k,candidate);
end $$;

revoke all on function amux.app_api_bound_secret(amux.app_api_callers),
 amux.app_api_issue_caller(boolean,uuid,uuid,uuid,uuid,text,text),
 amux.app_api_accept_candidate(uuid,uuid,text,text),
 amux.app_api_ensure_caller(uuid,uuid,text,text),
 amux.app_api_ensure_caller_v2(uuid,uuid,uuid,text,uuid,text)
 from public,anon,authenticated,service_role;
grant execute on function amux.app_api_ensure_caller(uuid,uuid,text,text),
 amux.app_api_ensure_caller_v2(uuid,uuid,uuid,text,uuid,text) to service_role;

CREATE OR REPLACE FUNCTION amux.app_api_default_put_core(p_caller_user_id uuid, p_environment_id uuid, p_target_app_id uuid, p_route_id uuid, p_expected_version integer, p_input jsonb, p_idempotency_key text, p_ciphertexts jsonb, p_new_caller uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'amux'
AS $function$
declare
 result jsonb; tid uuid; callers uuid[]; aid uuid; candidate text; provider amux.app_api_enrollments;
 prior amux.app_api_stage_one_idempotency; k amux.app_api_signing_keys; c amux.app_api_callers; deployed uuid;
begin
 -- Serialize retries on the target and all requested apps before looking
 -- for a receipt. The stage-one RPC still validates the entire payload,
 -- locks admin witnesses, route UUID and environment, and normalizes callers.
 if jsonb_typeof(p_input->'callerAppIds') is distinct from 'array' then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 if jsonb_array_length(p_input->'callerAppIds')>100 or jsonb_typeof(p_ciphertexts) is distinct from 'object' then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 begin
  callers:=array(select x::uuid from jsonb_array_elements_text(p_input->'callerAppIds') x order by 1);
 exception when invalid_text_representation then
  raise exception using errcode='PT422',message='app_api_invalid_callers';
 end;
 perform 1 from amux.apps where id=any(array_append(callers,p_target_app_id)) order by id for update;
 select * into prior from amux.app_api_stage_one_idempotency
  where environment_id=p_environment_id and key=p_idempotency_key;
 result:=amux.app_api_stage_one_put_core($1,$2,$3,$4,$5,$6,$7);
 tid:=amux.app_api_enrollment_lock($2,$3,$1,array(select team_id from amux.apps where id=$3));
 perform 1 from amux.app_links where app_id=any(callers) and team_id=tid order by app_id for share;
 if exists(select from unnest(callers) x where not amux.app_api_registry_allowed($2,x,array[tid])) then
  raise exception using errcode='PT403',message='app_api_forbidden';
 end if;
 if prior.key is not null then
  if prior.default_team_id is distinct from tid or not exists(
   select from amux.app_api_stage_one_routes where id=$4 and environment_id=$2 and target_app_id=$3
    and team_id=tid and version=(result->>'version')::integer and desired_generation=(result->>'desiredGeneration')::bigint
  ) then raise exception using errcode='PT409',message='app_api_idempotency_conflict';end if;
  return result;
 end if;
 update amux.app_api_stage_one_idempotency set default_team_id=tid where environment_id=$2 and key=$7;
 if not (p_input->>'enabled')::boolean then return result;end if;
 if exists(select from amux.apps where id=any(array_append(callers,$3))
  and (fc_status in ('uninstalling','uninstalled','uninstall_failed') or undeploy_operation is not null)) then
  raise exception using errcode='PT403',message='app_api_forbidden';
 end if;
 if exists(select from amux.app_api_enrollments where environment_id=$2 and state='suspended'
  and ((app_id=$3 and role='provider') or (app_id=any(callers) and role='caller'))) then
  raise exception using errcode='PT409',message='app_api_not_ready';
 end if;
 -- Two batches of four within the renewal TTL. Count enabled targets,
 -- never retained identities, and never block a withdrawal.
 if (select count(distinct target_app_id) from amux.app_api_stage_one_routes
     where environment_id=$2 and enabled and target_app_id<>$3)>=8 then
  raise exception using errcode='PT409',message='app_api_provider_limit';
 end if;
 -- A delta may retain pre-1B callers without enrollment records. Only
 -- prepare the new identity. Full Stage 1B PUT still prepares every caller.
 foreach aid in array callers loop
  if p_new_caller is not null and aid<>p_new_caller then continue; end if;
  if exists(select from amux.app_api_enrollments where environment_id=$2 and team_id=tid
    and app_id=aid and role='caller') then continue;end if;
  candidate:=p_ciphertexts->>aid::text;
  if jsonb_typeof(p_ciphertexts->aid::text) is distinct from 'string' or length(btrim(candidate)) not between 1 and 1500 then
   raise exception using errcode='PT422',message='app_api_invalid_input';
  end if;
  select * into c from amux.app_api_accept_candidate($2,aid,gen_random_uuid()::text,candidate);
  select d.attempt_id into deployed from amux.app_api_stage_one_deploy_receipts d
   cross join amux.app_api_bound_secret(c) s
   join amux.apps a on a.id=d.app_id and a.fc_status='live' and a.deployed_revision=d.app_revision and a.fc_function_name=d.function_name
   where d.attempt_id=c.deployed_attempt_id and d.app_id=aid and d.team_id=tid and d.environment_id=$2
   and d.caller_id=c.id and d.caller_revision=c.credential_revision and c.deployed_revision=d.caller_revision
   and c.deployed_app_revision=d.app_revision and d.caller_ciphertext_hash=encode(sha256(convert_to(s.ciphertext,'UTF8')),'hex');
  insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state,attempt_id,grant_managed)
   values($2,tid,aid,'caller',case when deployed is null then 'waiting_deploy' else 'ready' end,deployed,true);
 end loop;
 select * into provider from amux.app_api_enrollments where environment_id=$2 and team_id=tid
  and app_id=$3 and role='provider' for update;
 select * into k from amux.app_api_signing_keys where environment_id=$2 and app_id=$3 for update;
 if provider.reservation_id is null then
  select d.attempt_id into deployed from amux.app_api_stage_one_deploy_receipts d
   join amux.apps a on a.id=d.app_id and a.fc_status='live' and a.deployed_revision=d.app_revision and a.fc_function_name=d.function_name
   where d.attempt_id=k.deployed_attempt_id and d.app_id=$3 and d.team_id=tid and d.environment_id=$2
   and d.signing_key_id=k.key_id and d.signing_key_revision=k.revision;
  insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state,attempt_id,thumbprint,grant_managed)
   values($2,tid,$3,'provider',case when k.app_id is null then 'provisioning_key' else 'waiting_projection' end,deployed,
     (select public_key_thumbprint from amux.app_api_stage_one_deploy_receipts where attempt_id=deployed),true)
   returning * into provider;
 end if;
 if k.app_id is null and provider.grant_managed and provider.state in ('provisioning_key','waiting_projection') then
  update amux.app_api_enrollments set state='provisioning_key' where reservation_id=provider.reservation_id
   and state='waiting_projection';
  insert into amux.app_api_key_jobs(reservation_id,environment_id,app_id,revision)
   values(provider.reservation_id,$2,$3,1) on conflict(reservation_id) do nothing;
 end if;
 return result;
end $function$;

CREATE OR REPLACE FUNCTION amux.app_api_enrollment_mutate(p_environment_id uuid, p_app_id uuid, p_caller_user_id uuid, p_team_allowlist uuid[], p_role text, p_idempotency_key text, p_action text, p_expected_version integer, p_attempt_id uuid, p_ciphertext text, p_provider_limit integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'amux'
AS $function$
declare
 tid uuid; prior amux.app_api_stage_one_idempotency; item amux.app_api_enrollments;
 req jsonb; result jsonb; k amux.app_api_signing_keys; c amux.app_api_callers; fingerprint text; deployed uuid;
begin
 tid:=amux.app_api_enrollment_lock(p_environment_id,p_app_id,p_caller_user_id,p_team_allowlist);
 if p_role is null or p_role not in ('caller','provider') or p_action is null
  or p_action not in ('enroll','retry','suspend','acknowledge_guard_risk')
  or p_idempotency_key is null or length(btrim(p_idempotency_key))=0 or length(p_idempotency_key)>200 then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 select * into item from amux.app_api_enrollments where environment_id=p_environment_id and team_id=tid
  and app_id=p_app_id and role=p_role for update;
 req:=jsonb_build_object('appId',p_app_id,'teamId',tid,'role',p_role,'action',p_action,
  'expectedVersion',p_expected_version,'attemptId',p_attempt_id);
 select * into prior from amux.app_api_stage_one_idempotency where environment_id=p_environment_id and key=p_idempotency_key;
 if found then
  if prior.caller_user_id<>p_caller_user_id or prior.payload is distinct from
   req||jsonb_build_object('reservationId',item.reservation_id) then
   raise exception using errcode='PT409',message='app_api_idempotency_conflict';
  end if;
  return prior.result;
 end if;
 if p_action='enroll' and item.reservation_id is null then
  if p_role='caller' then
   select * into c from amux.app_api_accept_candidate(p_environment_id,p_app_id,gen_random_uuid()::text,p_ciphertext);
   select d.attempt_id into deployed from amux.app_api_stage_one_deploy_receipts d
    cross join amux.app_api_bound_secret(c) s
    join amux.apps a on a.id=d.app_id and a.fc_status='live' and a.deployed_revision=d.app_revision and a.fc_function_name=d.function_name
    where d.attempt_id=c.deployed_attempt_id and d.app_id=p_app_id and d.team_id=tid and d.environment_id=p_environment_id
    and d.caller_id=c.id and d.caller_revision=c.credential_revision and c.deployed_revision=d.caller_revision
    and c.deployed_app_revision=d.app_revision and d.caller_ciphertext_hash=encode(sha256(convert_to(s.ciphertext,'UTF8')),'hex');
  else
   if p_provider_limit is null or p_provider_limit not between 1 and 4 or
    (select count(*) from amux.app_api_enrollments where environment_id=p_environment_id and role='provider')>=p_provider_limit then
    raise exception using errcode='PT409',message='app_api_provider_limit';
   end if;
   select * into k from amux.app_api_signing_keys where environment_id=p_environment_id and app_id=p_app_id for update;
   if found then
    if k.team_id<>tid or k.key_id<>p_app_id::text||'-v1' then raise exception using errcode='PT409',message='app_api_identity_conflict';end if;
    select d.attempt_id,d.public_key_thumbprint into deployed,fingerprint from amux.app_api_stage_one_deploy_receipts d
     join amux.apps a on a.id=d.app_id and a.fc_status='live' and a.deployed_revision=d.app_revision and a.fc_function_name=d.function_name
     where d.attempt_id=k.deployed_attempt_id and d.app_id=p_app_id and d.team_id=tid and d.environment_id=p_environment_id
     and d.signing_key_id=k.key_id and d.signing_key_revision=k.revision;
   end if;
  end if;
  insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state,attempt_id,thumbprint)
  values(p_environment_id,tid,p_app_id,p_role,case when p_role='caller' then
   case when deployed is null then 'waiting_deploy' else 'ready' end
   when k.app_id is null then 'provisioning_key' else 'waiting_projection' end,deployed,fingerprint) returning * into item;
  if item.state='provisioning_key' then
   insert into amux.app_api_key_jobs(reservation_id,environment_id,app_id,revision)
    values(item.reservation_id,p_environment_id,p_app_id,1);
  end if;
 elsif p_action<>'enroll' then
  if item.version is null or item.version is distinct from p_expected_version then
   raise exception using errcode='PT409',message='app_api_version_conflict';end if;
  if p_action='suspend' then
   perform amux.app_api_withdraw_role(p_environment_id,p_app_id,p_role,p_caller_user_id);
   update amux.app_api_key_jobs set lease=null,worker_id=null,lease_until=null where reservation_id=item.reservation_id;
   item.state:='suspended';item.guard_status:='unverified';
  elsif p_action='acknowledge_guard_risk' then
   if p_role<>'provider' or item.state not in ('failed','verifying') or p_attempt_id is null
    or p_attempt_id is distinct from item.attempt_id or item.error_code is distinct from 'guard_unverified' then
    raise exception using errcode='PT409',message='app_api_version_conflict';end if;
   item.guard_status:='risk_accepted'; item.state:='verifying';
  else
   if item.state not in ('failed','suspended') then raise exception using errcode='PT409',message='app_api_version_conflict';end if;
   item.state:=case when p_role='caller' then case when item.attempt_id is null then 'waiting_deploy' else 'ready' end
    when exists(select from amux.app_api_key_jobs where reservation_id=item.reservation_id) then 'provisioning_key'
    else 'waiting_projection' end;
  end if;
  update amux.app_api_enrollments set state=item.state,guard_status=item.guard_status,error_code=null,
   updated_at=clock_timestamp(),version=version+1 where reservation_id=item.reservation_id;
 end if;
 result:=amux.app_api_get_enrollment(p_environment_id,p_app_id,p_caller_user_id,p_team_allowlist);
 insert into amux.app_api_stage_one_idempotency(environment_id,key,caller_user_id,payload,result)
  values(p_environment_id,p_idempotency_key,p_caller_user_id,req||jsonb_build_object('reservationId',item.reservation_id),result);
 return result;
end $function$;

CREATE OR REPLACE FUNCTION amux.app_api_stage_one_deploy_enrollment(p_environment_id uuid, p_app_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'amux'
AS $function$
  select jsonb_build_object(
    'caller', case when c.id is not null then jsonb_build_object(
      'id', c.id, 'revision', c.credential_revision, 'username', c.username,
      'secretKind', c.secret_kind, 'ciphertext', case when length(s.ciphertext) <= 1500 then s.ciphertext end
    ) || case when s.app_environment_id is null then '{}'::jsonb else jsonb_build_object(
      'appEnvironmentId',s.app_environment_id,'secretId',s.id,'encryptionVersion',s.encryption_version) end end,
    'signingKey', case when k.app_id is not null then jsonb_build_object(
      'appId', k.app_id, 'teamId', k.team_id, 'keyId', k.key_id, 'revision', k.revision,
      'publicKeyPem', case when length(k.public_key_pem) <= 4096 then k.public_key_pem end
    ) end
  )
  from amux.apps a
  join amux.app_api_environments e on e.id = p_environment_id
  left join amux.app_api_callers c on c.environment_id = e.id and c.app_id = a.id and c.team_id = a.team_id
  left join lateral amux.app_api_bound_secret(c) s on true
  left join amux.app_api_signing_keys k on k.environment_id = e.id and k.app_id = a.id and k.team_id = a.team_id
  where a.id = p_app_id;
$function$;

CREATE OR REPLACE FUNCTION amux.app_api_stage_one_finalize_deploy(p_environment_id uuid, p_app_id uuid, p_user_id uuid, p_operation_id uuid, p_token text, p_function_name text, p_attempt_id uuid, p_build_revision text, p_caller jsonb, p_signing_key jsonb, p_evidence jsonb, p_deployment jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'amux'
AS $function$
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
      from amux.app_secrets s where s.id = (amux.app_api_bound_secret(c)).id
        and s.revoked_at is null and s.credential_revision=c.credential_revision
        and (s.encryption_version=1 or (p_caller->>'secretId'=s.id::text
          and p_caller->>'appEnvironmentId'=s.app_environment_id::text and p_caller->>'encryptionVersion'='2'))
      for share;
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
end $function$;

CREATE OR REPLACE FUNCTION amux.app_api_stage_one_publisher_source(p_environment_id uuid, p_generation bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'amux'
AS $function$
  -- Lifecycle and route edits serialize on the environment. Non-locking App
  -- reads here avoid reversing their App-before-environment lock order. All
  -- grants, live deploy receipts and exact secret rows use one MVCC snapshot.
  with registry as (
    select exists(select from amux.app_api_enrollments where environment_id=p_environment_id) active
  ), eligible_targets as (
    select r.id,r.team_id,r.target_app_id,b.fc_endpoint,r.method,r.path,k.key_id,k.public_key_pem,k.revision,
      case when (select active from registry) then jsonb_build_object(
        'appCode',b.app_code,'attemptId',k.deployed_attempt_id,'functionName',b.fc_function_name,
        'appRevision',b.deployed_revision,'thumbprint',d.public_key_thumbprint) else '{}'::jsonb end binding
    from amux.app_api_stage_one_routes r
    join amux.apps b on b.id=r.target_app_id and b.team_id=r.team_id
    join amux.app_api_signing_keys k on k.environment_id=r.environment_id and k.app_id=b.id and k.team_id=b.team_id
    left join amux.app_api_enrollments provider on provider.environment_id=r.environment_id
      and provider.team_id=b.team_id and provider.app_id=b.id and provider.role='provider'
    left join amux.app_api_stage_one_deploy_receipts d on d.attempt_id=k.deployed_attempt_id
      and d.app_id=b.id and d.environment_id=r.environment_id and d.team_id=b.team_id and d.function_name=b.fc_function_name
      and d.app_revision=b.deployed_revision and d.build_revision=b.deployed_revision
      and d.signing_key_id=k.key_id and d.signing_key_revision=k.revision
    where (not (select active from registry) or (provider.state='ready' and provider.attempt_id=d.attempt_id
      and d.public_key_thumbprint=provider.thumbprint and provider.guard_status in ('probe_passed','risk_accepted')
      and b.deploy_token is null and b.undeploy_operation is null and amux.app_api_registry_allowed(r.environment_id,b.id,array[b.team_id])))
      and r.environment_id=p_environment_id and r.enabled and r.desired_generation<=p_generation
      and b.fc_status='live' and nullif(btrim(b.fc_endpoint),'') is not null and nullif(btrim(b.deployed_revision),'') is not null
      and k.deployed_app_revision=b.deployed_revision and k.revision=1 and k.deployed_revision=k.revision
      and k.key_id=b.id::text||'-v1' and length(k.public_key_pem)<=4096
  ), grants as (
    select tgt.id as route_id, c.id, c.environment_id, c.team_id, c.app_id, c.username, c.credential_revision, c.secret_kind,
      -- Keep the eligible grant visible on storage drift. NULL makes the
      -- controller abort before Admin writes and invalidates target proofs.
      case when length(s.ciphertext)<=1500 and d.caller_ciphertext_hash=encode(sha256(convert_to(s.ciphertext,'UTF8')),'hex')
        then s.ciphertext end ciphertext,c.deployed_attempt_id,
      case when s.encryption_version=1 then '{}'::jsonb else jsonb_build_object(
        'appEnvironmentId',s.app_environment_id,'secretId',s.id,'encryptionVersion',s.encryption_version) end binding
    from eligible_targets tgt
    join amux.app_api_stage_one_route_callers g on g.route_id=tgt.id and g.team_id=tgt.team_id
    join amux.apps a on a.id=g.caller_app_id and a.team_id=g.team_id
    join amux.app_api_callers c on c.environment_id=p_environment_id and c.app_id=a.id and c.team_id=a.team_id
    cross join lateral amux.app_api_bound_secret(c) s
    join amux.app_api_stage_one_deploy_receipts d
      on d.attempt_id=c.deployed_attempt_id and d.environment_id=c.environment_id and d.app_id=a.id and d.team_id=a.team_id
      and d.app_revision=a.deployed_revision and d.function_name=a.fc_function_name
      and d.caller_id=c.id and d.caller_revision=c.credential_revision
    where (not (select active from registry) or (a.deploy_token is null and a.undeploy_operation is null
      and amux.app_api_registry_allowed(p_environment_id,a.id,array[a.team_id]) and exists(
        select from amux.app_api_enrollments caller where caller.environment_id=p_environment_id
         and caller.app_id=a.id and caller.team_id=a.team_id and caller.role='caller' and caller.state='ready'
         and caller.attempt_id=c.deployed_attempt_id)))
      and a.fc_status='live' and nullif(btrim(a.fc_endpoint),'') is not null and nullif(btrim(a.deployed_revision),'') is not null
      and c.deployed_app_revision=a.deployed_revision and c.credential_revision=1 and c.deployed_revision=c.credential_revision
      and c.username='app-'||c.id::text
      and c.secret_kind='app_api_caller:'||p_environment_id::text||':'||a.id::text||':v1'
  )
  select jsonb_build_object(
    'routes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'teamId',t.team_id,'targetAppId',t.target_app_id,'fcEndpoint',t.fc_endpoint,'method',t.method,'path',t.path,
        'keyId',t.key_id,'publicKeyPem',t.public_key_pem,'keyRevision',t.revision,'callerAppIds',g.callers
      ) || t.binding order by t.team_id,t.target_app_id,t.method,t.path)
      from eligible_targets t
      join (select route_id,jsonb_agg(app_id order by app_id) callers from grants group by route_id) g on g.route_id=t.id
    ),'[]'::jsonb),
    'callers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id',g.id,'environmentId',g.environment_id,'teamId',g.team_id,'appId',g.app_id,'username',g.username,
        'credentialRevision',g.credential_revision,'secretKind',g.secret_kind,'ciphertext',g.ciphertext
      ) || g.binding || case when (select active from registry) then jsonb_build_object('attemptId',g.deployed_attempt_id)
                 else '{}'::jsonb end order by g.app_id)
      from (select distinct on (app_id) * from grants order by app_id,route_id) g
    ),'[]'::jsonb)
  );
$function$;
