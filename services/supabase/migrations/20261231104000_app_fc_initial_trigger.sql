-- The service verifies LATEST and the private Trigger before 'publish'.
-- Only metadata is checkpointed. Every reservation is single-use, including
-- after a timeout. Unknown results retain the original B1 fence.
create or replace function amux.fc_baseline(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb,p_step text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  o amux.app_environment_operations;
  e amux.app_environments; a amux.apps; s amux.app_environment_fc_switches;
  t jsonb:=p_input->'target'; policy jsonb:=p_input->'policy'; entry_data jsonb:=p_input->'entry';
  vid text:=entry_data->>'versionId'; publisher uuid; expected jsonb;
begin
  -- A placement can be introduced after upload admission. Check again
  -- before each write in the same lock order as B1 and begin_fc_release.
  if amux.app_api_b1_lock(p_app,p_environment) then
    raise exception 'fc_operation_blocked' using errcode='PT409';
  end if;
  o:=amux.fc_lock(p_user,p_app,p_environment,p_fence);
  if o.kind<>'deploy' or o.finished_at is not null then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  select * into strict e from amux.app_environments where id=p_environment;
  a:=amux.runtime_app(p_app,p_environment);
  if (p_input->>'publisherId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      and p_input->>'requestHash' ~ '^[0-9a-f]{64}$' and p_input->>'revision'=o.source_ref
      and p_input->>'gitCommitSha'=o.source_sha) is not true
    or not exists(select from amux.app_environment_deployments d join amux.app_releases l on l.id=d.release_id
      where d.id=o.attempt_id and d.environment_id=e.id and d.generation=e.generation and d.status='running'
        and d.release_id::text=p_input->>'releaseId' and d.config_ref is not distinct from e.desired_config_ref
        and l.app_id=p_app and l.manifest->'source'=o.snapshot->'sourcePin'
        and l.manifest#>>'{source,repositoryId}' like 'gitea:%' and l.manifest#>>'{artifact,kind}'='zip'
        and l.manifest->'artifact'=p_input->'artifact')
    then raise exception 'fc_release_changed' using errcode='PT409'; end if;
  publisher:=(p_input->>'publisherId')::uuid;
  if p_step='publish' then
    if o.state not in ('awaiting_build','building') or amux.read_fc_mode(p_app,e.id)<>'legacy'
      or exists(select from amux.app_environment_operations where id=publisher)
      or exists(select from amux.app_environment_fc_versions where operation_id=publisher
        or (environment_id=e.id and status<>'deleted'))
      or not exists(select from amux.app_environment_deployments where id=e.current_deployment_id
        and environment_id=e.id and status='succeeded')
      then raise exception 'fc_claim_conflict' using errcode='PT409'; end if;
    select jsonb_build_object('appId',p_app,'environmentId',e.id,'functionId',b.external_id,
        'functionName',a.fc_function_name,'accountId',b.account_id,'region',a.fc_region)
      into expected from amux.app_environment_bindings b where b.environment_id=e.id and b.purpose='function'
        and b.external_id ~ '^[A-Za-z0-9_-]{1,128}$' and b.infra_profile is not distinct from a.infra_profile
        and (b.manager='platform' or (b.manager='legacy' and b.generation=0));
    if not found or expected is distinct from t or (entry_data->'target'=t and entry_data->>'mode'='adopt'
      and entry_data->'versionId'='null' and entry_data->>'endpoint'=a.fc_endpoint
      and a.fc_endpoint ~ '^https://[a-z0-9-]+[.][a-z0-9-]+-vpc[.]fcapp[.]run$'
      and split_part(a.fc_endpoint,'.',2)=a.fc_region||'-vpc'
      and entry_data->>'triggerId' ~ '^[A-Za-z0-9_-]{1,128}$'
      and entry_data->>'checksum' ~ '^[0-9]{1,20}$' and entry_data->>'policyDigest' ~ '^[0-9a-f]{64}$'
      and entry_data->>'login'=coalesce(a.auth_mode,'none') and entry_data->>'routingDigest' ~ '^[0-9a-f]{64}$'
      and entry_data->'minInstances'=to_jsonb(case when a.start_spec->>'alwaysOn'='true' then 1 else 0 end)
      and policy=entry_data-array['target','versionId','mode','checksum','endpoint','triggerId','policyDigest']
      and policy-array['login','routingDigest','minInstances']='{}') is not true
      then raise exception 'fc_binding_changed' using errcode='PT409'; end if;

    -- Single-environment deployments recorded the function but not its trigger.
    -- Only repair the immutable initial environment under this publish fence.
    -- fc_check_switch below rejects any mismatch in the exclusive function,
    -- reserved address or trigger, rolling back the insertion before FC writes.
    if not exists(select from amux.app_environment_bindings where environment_id=e.id and purpose='trigger') then
      if e.id is distinct from amux.initial_app_environment(p_app) then
        raise exception 'fc_binding_changed' using errcode='PT409';
      end if;
      begin
        insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
          infra_profile,manager,external_id,generation)
        values(e.id,'trigger',t->>'accountId',a.fc_region,'trigger:'||(entry_data->>'triggerId'),
          a.infra_profile,'platform',entry_data->>'triggerId',e.generation);
      exception when unique_violation or exclusion_violation then
        raise exception 'fc_binding_changed' using errcode='PT409';
      end;
    end if;
    if (select count(*) from amux.app_environment_bindings where environment_id=e.id and purpose='trigger')<>1
      or not exists(select from amux.app_environment_bindings b where b.environment_id=e.id and b.purpose='trigger'
        and b.infra_profile is not distinct from a.infra_profile and coalesce(b.evidence->>'version','LATEST')='LATEST'
        and b.evidence->>'stableVersionId' is null)
      then raise exception 'fc_binding_changed' using errcode='PT409'; end if;

    insert into amux.app_environment_fc_state values(p_app,e.id,t->>'accountId',t->>'region',t->>'functionId',a.fc_function_name,'adopting');
    insert into amux.app_environment_fc_versions(app_id,environment_id,operation_id,baseline_owner,deployment_id,
      account_id,region,function_id,function_name,source,status)
      values(p_app,e.id,publisher,o.id,e.current_deployment_id,t->>'accountId',t->>'region',t->>'functionId',a.fc_function_name,'adopt','publishing');
    policy:=policy||jsonb_build_object('servingDeploymentId',e.current_deployment_id,
      'triggerId',entry_data->>'triggerId','endpoint',a.fc_endpoint);
    insert into amux.app_environment_fc_switches(operation_id,app_id,environment_id,actor_id,generation,request_hash,
      source_deployment_id,target_deployment_id,target,config_ref,policy,routing_snapshot,phase,entry)
      values(o.id,p_app,e.id,o.actor_id,o.generation,p_input->>'requestHash',e.current_deployment_id,o.attempt_id,
        t,e.desired_config_ref,policy,amux.fc_routing(a),'baseline_publish',entry_data) returning * into s;
    perform amux.fc_check_switch(s);
    insert into amux.fc_write_permits(attempt_id,environment_id,action) values(o.attempt_id,e.id,'claim');
    perform amux.environment_operation(p_user,p_app,e.id,'claim',p_fence||jsonb_build_object(
      'requestHash',p_input->'requestHash','revision',p_input->'revision','gitCommitSha',p_input->'gitCommitSha'));
    return jsonb_build_object('phase',p_step);
  end if;

  select * into s from amux.app_environment_fc_switches where operation_id=o.id;
  if not found or o.state<>'deploying' or o.request_hash is distinct from p_input->>'requestHash'
    or s.request_hash is distinct from o.request_hash or s.target is distinct from t
    or s.policy-array['endpoint','triggerId','servingDeploymentId'] is distinct from policy
    or (s.entry-'versionId') is distinct from (entry_data-'versionId')
    or (jsonb_typeof(entry_data->'versionId')='string' and vid ~ '^[1-9][0-9]*$') is not true
    or not exists(select from amux.app_environment_fc_versions where operation_id=publisher and baseline_owner=o.id
        and status='publishing' and deployment_id=s.source_deployment_id and version_id is not distinct from s.entry->>'versionId')
    then raise exception 'fc_baseline_conflict' using errcode='PT409'; end if;
  perform amux.fc_check_switch(s);
  if p_step='alias' and s.phase='baseline_publish' then
    update amux.app_environment_fc_versions set version_id=vid where operation_id=publisher;
  elsif vid is distinct from s.entry->>'versionId' then raise exception 'fc_baseline_conflict' using errcode='PT409';
  elsif p_step='scale' and s.phase='baseline_alias' and s.policy->>'minInstances'='1' then null;
  elsif p_step='update' and s.phase=(case when s.policy->>'minInstances'='1' then 'baseline_scale' else 'baseline_alias' end) then null;
  elsif p_step='verified' and s.phase='baseline_update' then
    update amux.app_environment_bindings set evidence=coalesce(evidence,'{}')||jsonb_build_object('version','stable','stableVersionId',vid)
      where environment_id=e.id and purpose='trigger' and external_id=s.policy->>'triggerId';
    update amux.app_environment_fc_versions set status='serving',switched_at=clock_timestamp() where operation_id=publisher;
    update amux.app_environment_fc_state set mode='stable' where environment_id=e.id;
    update amux.app_environment_fc_switches set phase='claimed',entry=null,from_version=vid,
      policy=s.policy||jsonb_build_object('from',vid) where operation_id=o.id returning * into s;
    perform amux.fc_check_switch(s);
    if row_security_active('amux.app_environment_variables'::regclass) then
      raise exception 'fc_variables_unavailable' using errcode='42501';
    end if;
    return jsonb_build_object('fcCandidate',s.policy,'envDeployedAt',o.snapshot->'envDeployedAt',
      'variables',coalesce((select jsonb_agg(jsonb_build_object('key',key,'value',value,'is_secret',is_secret,'ciphertext',ciphertext))
        from amux.app_environment_variables where environment_id=e.id),'[]'::jsonb));
  else raise exception 'fc_baseline_conflict' using errcode='PT409'; end if;
  update amux.app_environment_fc_switches set phase='baseline_'||p_step,entry=entry_data where operation_id=o.id;
  return jsonb_build_object('phase',p_step);
end $$;
