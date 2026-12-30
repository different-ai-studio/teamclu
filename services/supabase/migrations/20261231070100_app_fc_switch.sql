-- M1 and M2 use one migration owner. B1/B2 definers keep their owners.
do $preflight$
begin
  if exists(select from unnest(array['amux.begin_environment_release(uuid,uuid,uuid,jsonb)',
      'amux.environment_operation(uuid,uuid,uuid,text,jsonb)','amux.operation_fence(amux.app_environment_operations)',
      'amux.runtime_app(uuid,uuid)','amux.assert_environment_fence(uuid,uuid,uuid,bigint)']) sig
      where not has_function_privilege(current_user,sig,'execute'))
    or exists(select from unnest(array['amux.app_environment_runtime','amux.app_environment_deployments',
      'amux.app_releases','amux.app_environment_bindings','amux.app_environment_operations','amux.app_environments',
      'amux.app_environment_fc_versions','amux.app_environment_fc_state']) rel
      where not has_table_privilege(current_user,rel,'select') or row_security_active(rel::regclass))
    or exists(select from unnest(array['app_id','app_environment_id','id','kind','credential_revision','revoked_at']) col
      where not has_column_privilege(current_user,'amux.app_secrets',col,'select'))
    or row_security_active('amux.app_secrets'::regclass)
    or not has_column_privilege(current_user,'amux.app_environments','current_deployment_id','update')
    or not has_column_privilege(current_user,'amux.app_environment_runtime','projection','update')
    or not has_column_privilege(current_user,'amux.app_environment_bindings','evidence','update')
    then raise exception 'fc_switch_precheck' using errcode='42501'; end if;
end $preflight$;

-- B1 remains the only lock and projection writer for deployments.
-- Only a definer can insert a permit. It is consumed inside the same
-- transaction, including when B1 runs under a different function owner.
create table amux.fc_write_permits (
  attempt_id uuid primary key, environment_id uuid not null, action text not null, xid xid8 not null default pg_current_xact_id()
);
create table amux.app_environment_fc_switches (
  operation_id uuid primary key, app_id uuid not null, environment_id uuid not null,
  actor_id uuid not null, generation bigint not null, request_hash text not null,
  source_deployment_id uuid, target_deployment_id uuid not null,
  from_version text, to_version text, target jsonb not null,
  config_ref text, policy jsonb not null, routing_snapshot jsonb not null,
  phase text not null check(phase in ('claimed','latest','publish','bound','candidate','alias','scale','create','update','verified','succeeded','failed')),
  evidence jsonb, entry jsonb, projection jsonb, result jsonb, finish_hash bytea,
  started_at timestamptz not null default clock_timestamp(), observed_at timestamptz, finished_at timestamptz,
  unique(environment_id,generation),
  check(to_version is null or to_version ~ '^[1-9][0-9]*$'),
  check((phase in ('succeeded','failed'))=(finished_at is not null)),
  foreign key(app_id,environment_id) references amux.app_environments(app_id,id) on delete cascade,
  foreign key(environment_id,operation_id) references amux.app_environment_operations(environment_id,id),
  foreign key(environment_id,source_deployment_id) references amux.app_environment_deployments(environment_id,id),
  foreign key(environment_id,target_deployment_id) references amux.app_environment_deployments(environment_id,id)
);
alter table amux.fc_write_permits enable row level security;
alter table amux.app_environment_fc_switches enable row level security;
revoke all on amux.fc_write_permits,amux.app_environment_fc_switches from public,anon,authenticated,service_role;

create or replace function amux.guard_fc_legacy_writer() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare required_action text;
begin
  if tg_op='INSERT' then
    required_action:='begin';
  elsif old.snapshot ? 'fcRelease' then
    new.snapshot:=new.snapshot||'{"fcRelease":true}';
    if new.state=old.state then return new; end if;
    if new.state='deploying' then
      required_action:='claim';
      new.snapshot:=new.snapshot||jsonb_build_object('fcRequestHash',new.request_hash);
    elsif old.state='deploying' then required_action:='finish';
    else return new; end if;
  else return new; end if;
  delete from amux.fc_write_permits p where p.attempt_id=new.attempt_id and p.environment_id=new.environment_id
    and p.xid=pg_current_xact_id() and p.action=required_action;
  if found then
    new.snapshot:=new.snapshot||'{"fcRelease":true}';
  elsif tg_op<>'INSERT' or exists(select from amux.app_environment_fc_state where environment_id=new.environment_id) then
    raise exception 'versioned_entry_required' using errcode='PT409';
  end if;
  return new;
end $$;
create trigger guard_fc_transition before update on amux.app_environment_operations
  for each row when (old.kind='deploy') execute function amux.guard_fc_legacy_writer();

create function amux.begin_fc_release(p_user uuid,p_app uuid,p_environment uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare f jsonb; attempt uuid:=(p_input->>'attemptId')::uuid;
begin
  perform amux.environment_operation(p_user,p_app,p_environment,'read','{}');
  if p_input->>'kind' is distinct from 'deploy' or (p_input#>>'{sourcePin,repositoryId}' like 'gitea:%') is not true
    or exists(select from amux.environment_gateway_dependencies where app_id=p_app)
    or exists(select from amux.app_environment_gateways where app_id=p_app)
    or exists(select from amux.app_environments e where e.id=p_environment and
      (e.protected or (e.current_deployment_id is not null and amux.read_fc_mode(p_app,p_environment)<>'stable')))
    then raise exception 'fc_operation_blocked' using errcode='PT409'; end if;
  insert into amux.fc_write_permits(attempt_id,environment_id,action) values(attempt,p_environment,'begin');
  f:=amux.begin_environment_release(p_user,p_app,p_environment,p_input);
  delete from amux.fc_write_permits where attempt_id=attempt;
  if not exists(select from amux.app_environment_operations where id=(f->>'operationId')::uuid and snapshot ? 'fcRelease')
    then raise exception 'versioned_entry_required' using errcode='PT409'; end if;
  return f;
end $$;

create function amux.fc_lock(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb)
returns amux.app_environment_operations language plpgsql set search_path=pg_catalog as $$
declare o amux.app_environment_operations;
begin
  perform amux.environment_operation(p_user,p_app,p_environment,'read','{}');
  perform from amux.app_environments where app_id=p_app and id=p_environment and not protected for no key update;
  if not found or exists(select from amux.environment_gateway_dependencies where app_id=p_app)
    or exists(select from amux.app_environment_gateways where app_id=p_app)
    then raise exception 'fc_operation_blocked' using errcode='PT409'; end if;
  select q.* into o from amux.app_environment_operations q join amux.actors a on a.id=q.actor_id
    join amux.app_environments e on e.id=q.environment_id and e.generation=q.generation and e.binding_revision=q.binding_revision
    where q.environment_id=p_environment and q.app_id=p_app and a.user_id=p_user and amux.operation_fence(q)=p_fence
      and ((q.kind='deploy' and q.snapshot ? 'fcRelease') or q.kind in ('rollback','adopt')) for update of q;
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  if o.finished_at is null then perform amux.assert_environment_fence(p_app,p_environment,o.id,o.generation); end if;
  return o;
end $$;

-- A server-computed policy digest covers host resolution as well. Compare the
-- underlying persisted fields again under the app and runtime locks.
create function amux.fc_routing(a amux.apps) returns jsonb language sql immutable set search_path=pg_catalog as $$
  select jsonb_build_array(a.slug,a.app_code,a.org_id,a.auth_mode,a.auth_scope,a.auth_rules,a.auth_audience,
    a.custom_domain,a.custom_domain_verified_at,a.infra_profile,a.fc_function_name,a.fc_region,a.fc_endpoint,a.type,a.uses_app_code_domain)
$$;

create function amux.fc_check_switch(s amux.app_environment_fc_switches) returns void
language plpgsql set search_path=pg_catalog as $$
declare a amux.apps:=amux.runtime_app(s.app_id,s.environment_id); t jsonb:=s.target; k jsonb;
begin
  if a.id is null or amux.fc_routing(a) is distinct from s.routing_snapshot
    or (t->>'functionId' is not null and not exists(select from amux.app_environment_fc_state where environment_id=s.environment_id
      and account_id=t->>'accountId' and region=t->>'region' and function_name=t->>'functionName'
      and function_id=t->>'functionId' and mode=(case when s.from_version is null then 'adopting' else 'stable' end))) or not exists(select from amux.app_environments
      where id=s.environment_id and desired_config_ref is not distinct from s.config_ref
        and current_deployment_id is not distinct from s.source_deployment_id)
    or not exists(select from amux.app_environment_bindings where environment_id=s.environment_id
      and purpose='function_address' and external_id=t->>'functionName' and account_id=t->>'accountId'
      and region=t->>'region' and is_exclusive and subpath='' and generation<=s.generation
      and infra_profile is not distinct from a.infra_profile and resource_locator='function_address:'||a.fc_function_name)
    or (s.source_deployment_id is not null and (
      not exists(select from amux.app_environment_bindings where environment_id=s.environment_id and purpose='function'
        and account_id=t->>'accountId' and region=t->>'region' and is_exclusive and subpath='' and generation<=s.generation
        and external_id=t->>'functionId' and evidence->>'functionName'=a.fc_function_name and resource_locator='function:'||external_id)
      or not exists(select from amux.app_environment_bindings where environment_id=s.environment_id and purpose='trigger'
        and account_id=t->>'accountId' and region=t->>'region' and is_exclusive and subpath='' and generation<=s.generation
        and external_id=s.policy->>'triggerId' and resource_locator='trigger:'||external_id)))
    or (s.from_version is not null and not exists(select from amux.app_environment_fc_versions
      where environment_id=s.environment_id and status='serving' and version_id=s.from_version
        and deployment_id=s.source_deployment_id and function_id=t->>'functionId'))
    then raise exception 'fc_binding_changed' using errcode='PT409'; end if;
  for k in select value from jsonb_array_elements(s.evidence->'secretRefs') loop
    if k-array['secretId','kind','credentialRevision','revoked','gatewayEnvironmentId']<>'{}'
      or (k @> '{"revoked":false,"gatewayEnvironmentId":null}' and k->>'kind' in
        ('database_password','storage_token','action_token','cron_signing_key')) is not true
      or not exists(select from amux.app_secrets where app_id=s.app_id and app_environment_id=s.environment_id
      and id::text=k->>'secretId' and kind=k->>'kind' and revoked_at is null
      and credential_revision::text=k->>'credentialRevision')
      then raise exception 'fc_secret_changed' using errcode='PT409'; end if;
  end loop;
end $$;
create function amux.fc_candidate(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb,p_step text,p_input jsonb)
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
    and ev->>'runtimeConfigMac'=ev->>'desiredConfigMac' and ev->>'runtimeConfigMac' ~ '^[a-f0-9]{64}$'
    and ev->>'keyVersion' ~ '^[a-zA-Z0-9_.-]{1,64}$'
    and ((ev->'database'='null' and ev->>'ledgerState'='no_database' and ev->'ledgerDigest'='null'
        and not ev->'secretRefs' @> '[{"kind":"database_password"}]')
      or (jsonb_typeof(ev->'database')='object' and (ev->'database')-array['instance','database','schema','role']='{}'
        and (ev->'database') ?& array['instance','database','schema','role']
        and ev->'secretRefs' @> '[{"kind":"database_password"}]'
        and (ev->>'ledgerState'='unreadable' or (ev->>'ledgerState' in ('empty','present') and ev->>'ledgerDigest' ~ '^sha256:[0-9a-f]{64}$'))))
    and (select count(distinct item->>'kind') from jsonb_array_elements(ev->'secretRefs') item)=jsonb_array_length(ev->'secretRefs')
    and ev->'secretRefs' @> '[{"kind":"cron_signing_key","revoked":false,"gatewayEnvironmentId":null}]'
    and ev-array['attemptId','target','versionId','configRef','runtimeConfigMac','desiredConfigMac','artifactDigest',
      'keyVersion','secretRefs','database','ledgerState','ledgerDigest']='{}' then
    update amux.app_environment_fc_versions set status='candidate' where operation_id=o.id and status='publishing' and version_id=vid;
    if not found then raise exception 'fc_candidate_conflict' using errcode='PT409'; end if;
    update amux.app_environment_fc_switches set phase='candidate',evidence=ev where operation_id=o.id returning * into s;
    perform amux.fc_check_switch(s);
  else raise exception 'fc_candidate_conflict' using errcode='PT409'; end if;
  return case when s.evidence is null then '{"state":"pending"}'::jsonb
    else jsonb_build_object('state','candidate','versionId',s.to_version,'target',s.target) end;
end $$;
-- Checkpoint before each irreversible provider call. A missing response
-- cannot authorize a second provider mutation, even after a process restart.
create function amux.fc_switch(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb,p_step text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  o amux.app_environment_operations:=amux.fc_lock(p_user,p_app,p_environment,p_fence);
  e amux.app_environments; a amux.apps; s amux.app_environment_fc_switches; prior amux.app_environment_fc_switches;
  v amux.app_environment_fc_versions; entry_data jsonb:=p_input->'entry'; t jsonb:=entry_data->'target';
  dest text:=entry_data->>'versionId'; policy jsonb; data jsonb; receipt jsonb; instant timestamptz;
  h text:=p_input->>'requestHash'; f jsonb:=p_input->'functionBinding';
begin
  select * into strict e from amux.app_environments where id=p_environment;
  a:=amux.runtime_app(p_app,p_environment);
  select * into s from amux.app_environment_fc_switches where operation_id=o.id;
  if o.finished_at is not null then
    if p_step='finish' and s.phase='succeeded' and s.request_hash=h and e.current_deployment_id=s.target_deployment_id
      and s.finish_hash=sha256(convert_to(p_input::text,'UTF8'))
      and s.to_version=p_input->>'to' and s.from_version is not distinct from p_input->>'from'
      then return s.result; end if;
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  if p_step='not_written' and o.kind='deploy' and s.phase in ('claimed','latest') and h=s.request_hash
    and p_input->>'revision'=o.source_ref then
    insert into amux.fc_write_permits(attempt_id,environment_id,action) values(o.attempt_id,e.id,'finish');
    data:=amux.environment_operation(p_user,p_app,e.id,'finish',p_fence||jsonb_build_object(
      'requestHash',h,'revision',o.source_ref,'status','failed'));
    update amux.app_environment_fc_switches set phase='failed',finished_at=clock_timestamp() where operation_id=o.id;
    return data;
  end if;
  if s.operation_id is null and ((o.kind='adopt' and p_step='publish') or (o.kind='rollback' and p_step='alias')) then
    if t is distinct from o.snapshot->'fcTarget' or (o.kind='adopt' and h is distinct from o.request_key)
      or e.current_deployment_id is null or a.fc_endpoint is null
      or a.fc_endpoint is distinct from entry_data->>'endpoint' or h is null or h !~ '^[0-9a-f]{64}$'
      or (entry_data->>'login'=coalesce(a.auth_mode,'none') and entry_data->>'routingDigest' ~ '^[a-f0-9]{64}$'
        and entry_data->'minInstances'=to_jsonb(case when a.start_spec->>'alwaysOn'='true' then 1 else 0 end)) is not true
      then raise exception 'fc_binding_changed' using errcode='PT409'; end if;
    policy:=entry_data-array['target','versionId','mode','checksum','policyDigest'];
    if o.kind='adopt' then
      insert into amux.app_environment_fc_versions(app_id,environment_id,operation_id,deployment_id,account_id,region,
        function_id,function_name,source,status)
        values(p_app,e.id,o.id,e.current_deployment_id,t->>'accountId',t->>'region',t->>'functionId',t->>'functionName','adopt','publishing');
    else
      select * into strict v from amux.app_environment_fc_versions where environment_id=e.id and status='serving';
      select x.* into prior from amux.app_environment_fc_switches x join amux.app_environment_fc_versions y on y.operation_id=x.operation_id
        where x.target=t and x.to_version=dest and y.status='retained' and y.source='deploy' and x.phase='succeeded'
          and x.target_deployment_id::text=p_input->>'targetDeploymentId' and x.environment_id=e.id
          and x.config_ref is not distinct from e.desired_config_ref and x.evidence=p_input->'evidence'
          and x.entry->>'checksum'=entry_data->>'checksum' and x.entry->>'triggerId'=entry_data->>'triggerId'
          and x.entry->>'endpoint'=entry_data->>'endpoint' and x.entry->'minInstances'=entry_data->'minInstances'
          and x.evidence->>'ledgerState'<>'unreadable' and x.policy->>'routingDigest'=entry_data->>'routingDigest';
      if not found or v.version_id is distinct from p_input->>'from' then raise exception 'fc_rollback_blocked' using errcode='PT409'; end if;
    end if;
    insert into amux.app_environment_fc_switches(operation_id,app_id,environment_id,actor_id,generation,request_hash,
      source_deployment_id,target_deployment_id,from_version,to_version,target,config_ref,policy,routing_snapshot,phase,evidence,projection)
      values(o.id,p_app,e.id,o.actor_id,o.generation,h,e.current_deployment_id,coalesce(prior.target_deployment_id,e.current_deployment_id),
        v.version_id,prior.to_version,t,e.desired_config_ref,policy,amux.fc_routing(a),'candidate',prior.evidence,prior.projection) returning * into s;
  end if;
  if s.operation_id is null or h is distinct from s.request_hash then raise exception 'fc_switch_conflict' using errcode='PT409'; end if;
  perform amux.fc_check_switch(s);
  if p_step='finish' then
    if s.phase<>'verified' or s.to_version is distinct from p_input->>'to' or s.from_version is distinct from p_input->>'from'
      then raise exception 'fc_switch_unverified' using errcode='PT409'; end if;
    if o.kind='deploy' then
      if f->>'id' is distinct from s.target->>'functionId' or f->>'triggerId' is distinct from s.entry->>'triggerId'
        or p_input#>>'{deployment,fc_endpoint}' is distinct from s.entry->>'endpoint'
        or p_input#>>'{deployment,git_commit_sha}' is distinct from o.source_sha
        then raise exception 'fc_binding_changed' using errcode='PT409'; end if;
      insert into amux.fc_write_permits(attempt_id,environment_id,action) values(o.attempt_id,e.id,'finish');
      perform amux.environment_operation(p_user,p_app,e.id,'finish',p_fence||jsonb_build_object(
        'requestHash',h,'revision',o.source_ref,'status','succeeded','functionBinding',f,'deployment',p_input->'deployment'));
      if not exists(select from amux.app_environment_operations where id=o.id and state='succeeded' and finished_at is not null)
        then raise exception 'fc_activation_pending' using errcode='PT409'; end if;
    else
      if o.kind='rollback' then
        update amux.app_environments set current_deployment_id=s.target_deployment_id where id=e.id;
        update amux.app_environment_runtime set projection=projection||s.projection where environment_id=e.id;
      end if;
      update amux.app_environment_operations set state='succeeded',finished_at=clock_timestamp(),request_hash=h where id=o.id;
    end if;
    select jsonb_build_object('fc_status',projection->'fc_status','fc_endpoint',projection->'fc_endpoint',
      'runtime',projection->'runtime','start_spec',projection->'start_spec','deployed_revision',projection->'deployed_revision',
      'git_commit_sha',projection->'git_commit_sha','artifact_verification',projection->'artifact_verification',
      'env_deployed_at',projection->'env_deployed_at','deployed_type',projection->'deployed_type',
      'deployed_auth_mode',projection->'deployed_auth_mode','uses_app_code_domain',projection->'uses_app_code_domain')
      into strict data from amux.app_environment_runtime where environment_id=e.id;
    update amux.app_environment_bindings set evidence=coalesce(evidence,'{}')||jsonb_build_object('version','stable','stableVersionId',s.to_version)
      where environment_id=e.id and purpose='trigger' and external_id=s.entry->>'triggerId';
    if not found then raise exception 'fc_binding_changed' using errcode='PT409'; end if;
    update amux.app_environment_fc_state set mode='stable' where environment_id=e.id and function_id=s.target->>'functionId'
      and account_id=s.target->>'accountId' and region=s.target->>'region' and function_name=s.target->>'functionName';
    if not found then raise exception 'fc_binding_changed' using errcode='PT409'; end if;
    update amux.app_environment_fc_versions set status='retained' where environment_id=e.id and status='serving';
    update amux.app_environment_fc_versions set status='serving',switched_at=coalesce(switched_at,s.observed_at)
      where environment_id=e.id and version_id=s.to_version and deployment_id=s.target_deployment_id
        and function_id=s.target->>'functionId' and status in ('candidate','retained');
    if not found then raise exception 'fc_switch_unverified' using errcode='PT409'; end if;
    receipt:=jsonb_build_object('operationId',o.id,'generation',o.generation::text,'from',s.from_version,'to',s.to_version,
      'observedAt',s.observed_at,'servingDeploymentId',s.target_deployment_id);
    update amux.app_environment_fc_switches set phase='succeeded',projection=data,result=receipt,finish_hash=sha256(convert_to(p_input::text,'UTF8')),finished_at=clock_timestamp()
      where operation_id=o.id;
    return receipt;
  end if;
  if s.source_deployment_id is not null and (entry_data->>'policyDigest' ~ '^[a-f0-9]{64}$') is not true
    then raise exception 'fc_entry_conflict' using errcode='PT409'; end if;
  if t is distinct from s.target or s.from_version is distinct from p_input->>'from' or (entry_data-array['mode','target','versionId','checksum','minInstances','endpoint',
      'triggerId','login','routingDigest','policyDigest']) is distinct from '{}'::jsonb
    or entry_data->>'mode' is distinct from (case when o.kind='adopt' then 'adopt' when s.from_version is null then 'first' else 'stable' end)
    or not (entry_data @> (s.policy-array['from','servingDeploymentId','endpoint','triggerId']))
    or (entry_data->>'checksum' ~ '^[0-9]{1,20}$') is not true
    or (o.kind='deploy' and not exists(select from amux.app_environment_deployments d join amux.app_releases r on r.id=d.release_id
       where d.id=o.attempt_id and r.manifest#>>'{artifact,crc64}'=entry_data->>'checksum'))
    or (s.source_deployment_id is not null and (entry_data->>'triggerId' is distinct from s.policy->>'triggerId'
      or entry_data->>'endpoint' is distinct from s.policy->>'endpoint'))
    or (s.entry is not null and (s.entry->>'checksum' is distinct from entry_data->>'checksum'
      or (s.source_deployment_id is not null and s.entry->>'policyDigest' is distinct from entry_data->>'policyDigest')))
    then raise exception 'fc_entry_conflict' using errcode='PT409'; end if;
  if p_step='publish' and o.kind='adopt' and s.phase='candidate' and dest is null then null;
  elsif p_step='alias' and s.phase='publish' and o.kind='adopt' and dest ~ '^[1-9][0-9]*$' then
    update amux.app_environment_fc_versions set version_id=dest,status='candidate' where operation_id=o.id and status='publishing';
  elsif dest is null or dest is distinct from s.to_version then raise exception 'fc_switch_conflict' using errcode='PT409';
  elsif p_step='alias' and s.phase='candidate' and o.kind<>'adopt' and s.from_version is not distinct from p_input->>'from' then null;
  elsif p_step='scale' and s.phase='alias' and s.from_version is null and s.policy->>'minInstances'='1' then null;
  elsif s.from_version is null and p_step=(case when o.kind='adopt' then 'update' else 'create' end)
    and s.phase=(case when s.policy->>'minInstances'='1' then 'scale' else 'alias' end) then null;
  elsif p_step='verified' and ((s.phase='alias' and s.from_version is not null) or s.phase in ('create','update'))
    and entry_data->>'triggerId' ~ '^[A-Za-z0-9_-]{1,128}$' and entry_data->>'endpoint' ~ '^https://[a-z0-9-]+[.][a-z0-9-]+-vpc[.]fcapp[.]run$'
    and split_part(entry_data->>'endpoint','.',2)=(t->>'region')||'-vpc'
    and entry_data->>'policyDigest' ~ '^[a-f0-9]{64}$'
    and (s.source_deployment_id is null or s.entry->>'policyDigest'=entry_data->>'policyDigest')
    then instant:=clock_timestamp();
  else raise exception 'fc_switch_conflict' using errcode='PT409'; end if;
  update amux.app_environment_fc_switches set phase=p_step,entry=entry_data,to_version=dest,observed_at=instant where operation_id=o.id;
  return jsonb_build_object('phase',p_step);
end $$;
revoke all on function amux.fc_lock(uuid,uuid,uuid,jsonb),amux.fc_check_switch(amux.app_environment_fc_switches),
  amux.fc_routing(amux.apps),amux.begin_fc_release(uuid,uuid,uuid,jsonb),amux.fc_candidate(uuid,uuid,uuid,jsonb,text,jsonb),
  amux.fc_switch(uuid,uuid,uuid,jsonb,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function amux.begin_fc_release(uuid,uuid,uuid,jsonb),amux.fc_candidate(uuid,uuid,uuid,jsonb,text,jsonb),
  amux.fc_switch(uuid,uuid,uuid,jsonb,text,jsonb) to service_role;

-- Service-only evidence for an authorized, same-environment selection. The
-- reader does not grant rollback. The alias reservation checks the binding,
-- original deployment and retained status again after operation admission.
create function amux.read_fc_deployment(p_user uuid,p_app uuid,p_environment uuid,p_deployment uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
  perform amux.environment_operation(p_user,p_app,p_environment,'read','{}');
  select jsonb_build_object('generation',e.generation::text,'servingDeploymentId',e.current_deployment_id,
      'servingVersionId',live.version_id,'targetDeploymentId',d.id,'target',s.target,'versionId',v.version_id,
      'entry',s.entry,'source',v.source,'evidence',s.evidence,'status',v.status,'receipt',s.result,
      'releaseId',d.release_id,'artifactDigest',d.artifact_digest)
    into result from amux.app_environments e
    join amux.app_environment_fc_state st on st.environment_id=e.id and st.mode='stable'
    join amux.app_environment_fc_versions live on live.environment_id=e.id and live.status='serving'
      and live.deployment_id=e.current_deployment_id and live.function_id=st.function_id
    join amux.app_environment_deployments d on d.environment_id=e.id and d.verified_id=p_deployment
    join amux.app_environment_fc_versions v on v.environment_id=e.id and v.deployment_id=d.id
      and (v.account_id,v.region,v.function_id,v.function_name)=(st.account_id,st.region,st.function_id,st.function_name)
    join amux.app_environment_fc_switches s on s.operation_id=v.operation_id and s.phase='succeeded'
    where e.app_id=p_app and e.id=p_environment;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  return result;
end $$;
revoke all on function amux.read_fc_deployment(uuid,uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function amux.read_fc_deployment(uuid,uuid,uuid,uuid) to service_role;
