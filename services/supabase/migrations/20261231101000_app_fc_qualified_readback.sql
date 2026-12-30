-- Same C1 owner and service_role-only ACLs as the original functions.
-- Qualified numeric versions and the current desired environment are compared
-- in memory. The receipt records the verification method, never a value hash.
create or replace function amux.fc_candidate(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb,p_step text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  o amux.app_environment_operations:=amux.fc_lock(p_user,p_app,p_environment,p_fence);
  e amux.app_environments; a amux.apps; s amux.app_environment_fc_switches; v amux.app_environment_fc_versions;
  t jsonb:=p_input->'target'; policy jsonb:=p_input->'policy'; b jsonb; m jsonb; r jsonb;
  ev jsonb:=p_input->'evidence'; vid text:=p_input->>'versionId';
begin
  if o.kind<>'deploy' or o.finished_at is not null then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  select * into strict e from amux.app_environments where id=p_environment;
  a:=amux.runtime_app(p_app,p_environment);
  select l.manifest into m from amux.app_environment_deployments d join amux.app_releases l on l.id=d.release_id
    where d.id=o.attempt_id and d.environment_id=e.id and d.generation=e.generation and d.status='running'
      and d.release_id::text=p_input->>'releaseId' and d.config_ref is not distinct from e.desired_config_ref
      and l.app_id=p_app and l.manifest->'source'=o.snapshot->'sourcePin'
      and l.manifest#>>'{source,repositoryId}' like 'gitea:%' and l.manifest#>>'{artifact,kind}'='zip';
  if not found or a.id is null or m->'artifact' is distinct from p_input->'artifact'
    then raise exception 'fc_release_changed' using errcode='PT409'; end if;
  if p_step='claim' then
    if o.state not in ('awaiting_build','building') or (policy->>'routingDigest' ~ '^[a-f0-9]{64}$'
      and policy->>'login'=coalesce(a.auth_mode,'none') and policy->'minInstances' in ('0','1')
      and policy-array['login','routingDigest','minInstances']='{}') is not true
      then raise exception 'fc_claim_conflict' using errcode='PT409'; end if;
    select * into v from amux.app_environment_fc_versions where environment_id=e.id and status='serving';
    if e.current_deployment_id is null then
      if found or amux.read_fc_mode(p_app,e.id)<>'legacy' or a.fc_endpoint is not null or exists(
        select from amux.app_environment_bindings where environment_id=e.id and purpose in ('trigger','function'))
        then raise exception 'fc_binding_changed' using errcode='PT409'; end if;
    elsif v.deployment_id is distinct from e.current_deployment_id or amux.read_fc_mode(p_app,e.id)<>'stable'
      or a.fc_endpoint is null or v.function_name is distinct from a.fc_function_name
      or (policy->>'minInstances')::int<>(case when a.start_spec->>'alwaysOn'='true' then 1 else 0 end)
      then raise exception 'fc_binding_changed' using errcode='PT409'; end if;
    select jsonb_build_object('appId',p_app,'environmentId',e.id,'functionName',a.fc_function_name,
      'functionId',v.function_id,'accountId',account_id,'region',a.fc_region) into strict b
      from amux.app_environment_bindings where environment_id=e.id and purpose='function_address';
    if b is distinct from t then raise exception 'fc_binding_changed' using errcode='PT409'; end if;
    policy:=policy||jsonb_build_object('from',v.version_id,'servingDeploymentId',e.current_deployment_id,
      'triggerId',(select external_id from amux.app_environment_bindings where environment_id=e.id and purpose='trigger'),
      'endpoint',a.fc_endpoint);
    insert into amux.fc_write_permits(attempt_id,environment_id,action) values(o.attempt_id,e.id,'claim');
    r:=amux.environment_operation(p_user,p_app,e.id,'claim',p_fence||jsonb_build_object(
      'requestHash',p_input->'requestHash','revision',p_input->'revision','gitCommitSha',p_input->'gitCommitSha'));
    insert into amux.app_environment_fc_switches(operation_id,app_id,environment_id,actor_id,generation,request_hash,
      source_deployment_id,target_deployment_id,from_version,target,config_ref,policy,routing_snapshot,phase)
      values(o.id,p_app,e.id,o.actor_id,o.generation,p_input->>'requestHash',e.current_deployment_id,o.attempt_id,
        v.version_id,t,e.desired_config_ref,policy,amux.fc_routing(a),'claimed') returning * into s;
    perform amux.fc_check_switch(s);
    return r||jsonb_build_object('fcCandidate',policy);
  end if;
  select * into s from amux.app_environment_fc_switches where operation_id=o.id;
  if not found or o.state<>'deploying' or o.request_hash is distinct from p_input->>'requestHash'
    or (t-'functionId') is distinct from (s.target-'functionId')
    or (s.source_deployment_id is not null and s.target is distinct from t)
    then raise exception 'fc_candidate_conflict' using errcode='PT409'; end if;
  perform amux.fc_check_switch(s);
  if p_step='latest' and t->>'functionId' is not distinct from (case when s.from_version is not null then s.target->>'functionId' end) then
    if s.phase='claimed' then
      update amux.app_environment_fc_switches set phase='latest' where operation_id=o.id;
      return '{"state":"write"}';
    end if;
  elsif p_step='reserve' and t->>'functionId' ~ '^[a-zA-Z0-9_-]{1,128}$' and (s.phase='latest' or s.target=t) then
    if s.phase='latest' then
      if s.source_deployment_id is null then
        insert into amux.app_environment_fc_state values(p_app,e.id,t->>'accountId',t->>'region',t->>'functionId',t->>'functionName','adopting');
      end if;
      insert into amux.app_environment_fc_versions(app_id,environment_id,operation_id,deployment_id,account_id,region,
        function_id,function_name,source,status)
        values(p_app,e.id,o.id,o.attempt_id,t->>'accountId',t->>'region',t->>'functionId',t->>'functionName','deploy','publishing');
      update amux.app_environment_fc_switches set phase='publish',target=t where operation_id=o.id;
      return '{"state":"reserved"}';
    end if;
  elsif p_step='bound' and s.phase='publish' and s.target=t and vid ~ '^[1-9][0-9]*$' then
    update amux.app_environment_fc_versions set version_id=vid where operation_id=o.id and status='publishing' and version_id is null;
    if not found then raise exception 'fc_candidate_conflict' using errcode='PT409'; end if;
    update amux.app_environment_fc_switches set phase='bound',to_version=vid where operation_id=o.id;
    return jsonb_build_object('state','bound','versionId',vid);
  elsif p_step='candidate' and s.phase='bound' and s.target=t and s.to_version=vid and ev->'target'=t
    and ev->>'attemptId'=o.attempt_id::text and ev->>'versionId'=vid and ev->>'artifactDigest'=m#>>'{artifact,digest}'
    and ev->'configRef' is not distinct from coalesce(to_jsonb(s.config_ref),'null')
    -- During rollout an older worker may still submit a genuine MAC pair.
    -- A readback receipt cannot carry either MAC or the old key version.
    and ((ev->>'configVerification'='qualified_readback_v1' and
          not (ev ?| array['runtimeConfigMac','desiredConfigMac','keyVersion']))
      or (not (ev ? 'configVerification') and ev->>'runtimeConfigMac'=ev->>'desiredConfigMac'
          and ev->>'runtimeConfigMac' ~ '^[a-f0-9]{64}$' and ev->>'keyVersion' ~ '^[a-zA-Z0-9_.-]{1,64}$'))
    and ((ev->'database'='null' and ev->>'ledgerState'='no_database' and ev->'ledgerDigest'='null'
        and not ev->'secretRefs' @> '[{"kind":"database_password"}]')
      or (jsonb_typeof(ev->'database')='object' and (ev->'database')-array['instance','database','schema','role']='{}'
        and (ev->'database') ?& array['instance','database','schema','role']
        and ev->'secretRefs' @> '[{"kind":"database_password"}]'
        and (ev->>'ledgerState'='unreadable' or (ev->>'ledgerState' in ('empty','present') and ev->>'ledgerDigest' ~ '^sha256:[0-9a-f]{64}$'))))
    and (select count(distinct item->>'kind') from jsonb_array_elements(ev->'secretRefs') item)=jsonb_array_length(ev->'secretRefs')
    and ev->'secretRefs' @> '[{"kind":"cron_signing_key","revoked":false,"gatewayEnvironmentId":null}]'
    and ev-array['attemptId','target','versionId','configRef','runtimeConfigMac','desiredConfigMac','artifactDigest',
      'keyVersion','configVerification','secretRefs','database','ledgerState','ledgerDigest']='{}' then
    update amux.app_environment_fc_versions set status='candidate' where operation_id=o.id and status='publishing' and version_id=vid;
    if not found then raise exception 'fc_candidate_conflict' using errcode='PT409'; end if;
    update amux.app_environment_fc_switches set phase='candidate',evidence=ev where operation_id=o.id returning * into s;
    perform amux.fc_check_switch(s);
  else raise exception 'fc_candidate_conflict' using errcode='PT409'; end if;
  return case when s.evidence is null then '{"state":"pending"}'::jsonb
    else jsonb_build_object('state','candidate','versionId',s.to_version,'target',s.target) end;
end $$;

create or replace function amux.fc_alias_dispatch(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb,
  p_step text,p_hash text,p_digest text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  data jsonb;
  s amux.app_environment_fc_switches;
begin
  -- Take M2's environment/operation locks and recheck the request, live
  -- authority, publisher, deployment and bindings before any checkpoint.
  data:=amux.fc_reconcile(p_user,p_app,p_environment,p_fence,
    case when p_step='dispatched' then 'dispatched' else 'read' end,p_hash);
  select * into strict s from amux.app_environment_fc_switches where operation_id=(data->>'operationId')::uuid;
  if p_step in ('prepare','rejected','refused') then
    if s.phase<>'alias' or s.from_version is null or s.alias_dispatched_at is not null or s.alias_rejected
      or p_digest is null or p_digest !~ '^[a-f0-9]{64}$'
      or (p_step='prepare' and s.alias_marker_digest is not null)
      or (p_step in ('rejected','refused') and s.alias_marker_digest is distinct from p_digest)
      then raise exception 'fc_dispatch_conflict' using errcode='PT409'; end if;
    update amux.app_environment_fc_switches set alias_marker_digest=p_digest,alias_refused=(p_step='refused'),
      alias_rejected=(p_step in ('rejected','refused'))
      where operation_id=s.operation_id returning * into s;
  elsif p_step is null or p_step not in ('read','dispatched') or p_digest is not null then
    raise exception 'fc_dispatch_conflict' using errcode='PT409';
  end if;
  -- Never persist drafts in switch evidence. Only an authorized recovery
  -- read under the existing deployment lock needs the current variables.
  if p_step='read' and data->>'kind'='deploy' and s.phase in ('alias','verified') then
    if row_security_active('amux.app_environment_variables'::regclass)
      then raise exception 'fc_variables_unavailable' using errcode='42501'; end if;
    data:=data||jsonb_build_object('variables',coalesce((select jsonb_agg(jsonb_build_object(
      'key',key,'value',value,'is_secret',is_secret,'ciphertext',ciphertext))
      from amux.app_environment_variables where environment_id=s.environment_id),'[]'::jsonb));
  end if;
  return data||jsonb_build_object('markerDigest',s.alias_marker_digest,'rejected',s.alias_rejected);
end $$;
