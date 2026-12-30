-- The C1 owner must be allowed to obtain B1's gateway locks without
-- exposing the private helper or granting direct access to API roles.
do $preflight$
begin
  if not has_function_privilege((select proowner from pg_proc where oid=
      'amux.begin_fc_release(uuid,uuid,uuid,jsonb)'::regprocedure),'amux.app_api_b1_lock(uuid,uuid)','execute')
    or not has_function_privilege(current_user,'amux.app_api_b1_lock(uuid,uuid)','execute') then
    raise exception 'fc_baseline_precheck' using errcode='42501';
  end if;
end $preflight$;

-- One B1 operation publishes two different FC markers. The old immutable
-- version retains its publisher even if the following candidate fails.
-- Preserve existing publisher PKs, references, grants and operation history.
alter table amux.app_environment_fc_versions
  add column baseline_owner uuid unique,
  add column owner_operation_id uuid generated always as (coalesce(baseline_owner,operation_id)) stored,
  add constraint fc_baseline_owner check (baseline_owner is null or
    (source='adopt' and deployment_id is not null and operation_id<>baseline_owner)),
  drop constraint app_environment_fc_versions_environment_id_operation_id_fkey,
  add foreign key(environment_id,owner_operation_id) references amux.app_environment_operations(environment_id,id);

-- Distinct reservations keep candidate and terminal APIs closed until
-- the old trigger has been read back on the pinned version.
alter table amux.app_environment_fc_switches
  drop constraint app_environment_fc_switches_phase_check,
  add constraint app_environment_fc_switches_phase_check check(phase in (
    'baseline_publish','baseline_alias','baseline_scale','baseline_update',
    'claimed','latest','publish','bound','candidate','alias','scale','create','update','verified','succeeded','failed'));

create or replace function amux.begin_fc_release(p_user uuid,p_app uuid,p_environment uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare f jsonb; attempt uuid:=(p_input->>'attemptId')::uuid; scoped boolean;
begin
  -- Acquire the same peer/app locks in B1 order. B1's generic read is
  -- intentionally closed to legacy gateway associations, while a deploy
  -- may pass the dedicated scope and authorization checks during begin.
  scoped:=amux.app_api_b1_lock(p_app,p_environment);
  if scoped or exists(select from amux.environment_gateway_dependencies where app_id=p_app) then
    if p_input->>'kind' is distinct from 'deploy' or not exists(
      select from amux.app_environments where app_id=p_app and id=p_environment and not protected)
      or amux.read_fc_mode(p_app,p_environment)<>'legacy' then
      raise exception 'fc_operation_blocked' using errcode='PT409';
    end if;
    return amux.begin_environment_release(p_user,p_app,p_environment,p_input);
  end if;
  perform amux.environment_operation(p_user,p_app,p_environment,'read','{}');
  if p_input->>'kind' is distinct from 'deploy' or (p_input#>>'{sourcePin,repositoryId}' like 'gitea:%') is not true
    or exists(select from amux.app_environments e where e.id=p_environment and
      (e.protected or amux.read_fc_mode(p_app,p_environment)='adopting'))
    then raise exception 'fc_operation_blocked' using errcode='PT409'; end if;
  insert into amux.fc_write_permits(attempt_id,environment_id,action) values(attempt,p_environment,'begin');
  f:=amux.begin_environment_release(p_user,p_app,p_environment,p_input);
  delete from amux.fc_write_permits where attempt_id=attempt;
  if not exists(select from amux.app_environment_operations where id=(f->>'operationId')::uuid and snapshot ? 'fcRelease')
    then raise exception 'versioned_entry_required' using errcode='PT409'; end if;
  return f;
end $$;

create or replace function amux.fc_purge_history() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_environments where id=old.environment_id and lifecycle='purging')
    and not exists(select from amux.app_environment_fc_state where environment_id=old.environment_id)
    and not exists(select from amux.app_environment_fc_versions where environment_id=old.environment_id and status<>'deleted')
    then
    delete from amux.app_environment_fc_switches where operation_id=old.id;
    delete from amux.app_environment_fc_versions where owner_operation_id=old.id;
  end if;
  return old;
end $$;

create or replace function amux.fc_inventory(eid uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
  with owned as (
    select v.*,case when v.baseline_owner is not null and v.switched_at is not null
        then 'succeeded' else o.state end as state,o.generation,d.release_id,d.recoverable,
      exists(select from amux.app_fc_references where publisher=v.operation_id)
      or exists(select from amux.app_release_references where release_id=d.release_id and kind in ('approval','rollback')) held
    from amux.app_environment_fc_versions v join amux.app_environment_operations o on o.id=v.owner_operation_id
    join amux.app_environment_fc_state s on s.environment_id=v.environment_id and s.mode='stable'
      and (s.account_id,s.region,s.function_id,s.function_name)=(v.account_id,v.region,v.function_id,v.function_name)
    left join amux.app_environment_deployments d on d.id=v.deployment_id and d.environment_id=eid
    where v.environment_id=eid and v.status<>'deleted' and o.finished_at is not null
  ), recent as (
    select operation_id from owned where switched_at is not null
    order by switched_at desc,generation desc limit 5
  )
  select jsonb_build_object('target',x.target,'generation',e.generation::text,'revision',e.binding_revision::text,
    'profile',a.infra_profile,'serving',live.version_id,'aliasOwner',x.operation_id,'aliasDigest',x.alias_marker_digest,
    'triggerId',tr.external_id,'versions',(select jsonb_object_agg(version_id,operation_id) from owned),
    'blocked',exists(select from owned where held or status='deleting'),
    'candidates',coalesce((select jsonb_agg(jsonb_build_object('versionId',version_id,'publisher',operation_id,
      'pending',status='deleting') order by (status='deleting') desc,switched_at nulls last,version_id)
      from owned where not held and not coalesce(recoverable,false) and deployment_id is distinct from e.current_deployment_id and (
        status='deleting' or (status='retained' and state='succeeded' and operation_id not in (select operation_id from recent))
        or (status='failed' and state='failed' and switched_at is null and failed_at<=statement_timestamp()-interval '24 hours'))),'[]'))
  from amux.app_environments e join amux.apps a on a.id=e.app_id
    join owned live on live.status='serving' and live.deployment_id=e.current_deployment_id and live.state='succeeded'
    -- If a candidate was conclusively rejected after the baseline was
    -- verified, the original alias is owned by that deploy, not by the
    -- baseline publisher. No candidate alias marker was used for it.
    join lateral (
      (select operation_id,target,alias_marker_digest,entry->>'triggerId' as trigger_id,to_version,target_deployment_id
        from amux.app_environment_fc_switches where environment_id=eid and phase='succeeded'
          and live.baseline_owner is null order by generation desc limit 1)
      union all
      select operation_id,target,null,policy->>'triggerId',from_version,source_deployment_id
        from amux.app_environment_fc_switches where environment_id=eid and phase='failed'
          and operation_id=live.baseline_owner
    ) x on x.to_version=live.version_id and x.target_deployment_id=live.deployment_id
    join amux.app_environment_bindings tr on tr.environment_id=e.id and tr.purpose='trigger'
      and tr.is_exclusive and tr.external_id is not null and tr.evidence->>'version'='stable'
      and tr.evidence->>'stableVersionId'=live.version_id and tr.account_id=live.account_id and tr.region=live.region
      and tr.subpath='' and tr.generation<=e.generation and tr.resource_locator='trigger:'||tr.external_id
      and tr.external_id=x.trigger_id
    where e.id=eid and e.lifecycle='active' and not e.frozen and not e.protected and e.recycle_batch_id is null
      and a.multi_environment_enabled_at is not null and a.recycle_batch_id is null and not a.copy_deployment_pending and a.custom_domain is null
      and x.target=jsonb_build_object('appId',a.id,'environmentId',e.id,'functionId',live.function_id,
        'functionName',live.function_name,'accountId',live.account_id,'region',live.region)
      and exists(select from amux.app_environment_migrations where app_id=a.id and phase='active')
      and exists(select from amux.app_secret_mode where singleton and enabled)
      and not coalesce((select frozen from amux.app_environment_cutovers where app_id=a.id order by generation desc limit 1),false)
      and not exists(select from amux.app_environment_drains where app_id=a.id)
      and not exists(select from amux.app_lifecycle_operations where app_id=a.id and status<>'succeeded')
      and not exists(select from amux.environment_gateway_dependencies where app_id=a.id)
      and not exists(select from amux.app_environment_gateways where app_id=a.id)
      and not exists(select from amux.app_api_enrollments where app_id=a.id)
      and not exists(select from amux.app_environment_fc_switches where environment_id=e.id and finished_at is null)
      and (select count(*) from owned)=(select count(*) from amux.app_environment_fc_versions where environment_id=e.id and status<>'deleted')
      and not exists(select from owned where status in ('publishing','candidate') or version_id is null)
      and (select count(distinct b.purpose) from amux.app_environment_bindings b where b.environment_id=e.id
        and b.account_id=live.account_id and b.region=live.region and b.is_exclusive and b.generation<=e.generation
        and b.subpath='' and b.infra_profile is not distinct from a.infra_profile and (
          (b.purpose='function' and b.external_id=live.function_id and b.resource_locator='function:'||live.function_id
            and b.evidence->>'functionName'=live.function_name and (b.manager='platform' or (b.manager='legacy' and b.generation=0)))
          or (b.purpose='function_address' and b.external_id=live.function_name and b.resource_locator='function_address:'||live.function_name)))=2
$$;

-- The service verifies LATEST and the private Trigger before 'publish'.
-- Only metadata is checkpointed. Every reservation is single-use, including
-- after a timeout. Unknown results retain the original B1 fence.
create function amux.fc_baseline(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb,p_step text,p_input jsonb)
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
revoke all on function amux.fc_baseline(uuid,uuid,uuid,jsonb,text,jsonb) from public,anon,authenticated;
grant execute on function amux.fc_baseline(uuid,uuid,uuid,jsonb,text,jsonb) to service_role;
