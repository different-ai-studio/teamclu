-- Service state lives in the same immutable environment projection as the
-- deployment. Seed once, never follow either default pointer.
create function amux.service_defaults(p_environment uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('auth_mode',a.auth_mode,'auth_rules',a.auth_rules,'auth_scope',a.auth_scope,
   'auth_audience',a.auth_audience,'storage_quota_bytes',a.storage_quota_bytes,
   'storage_bytes',case when m.initial_environment_id=e.id then a.storage_bytes end,
   'storage_counted_at',case when m.initial_environment_id=e.id then a.storage_counted_at end)
 from amux.app_environments e join amux.apps a on e.app_id=a.id
 left join amux.app_environment_migrations m on m.app_id=a.id where e.id=p_environment
$$;
create function amux.seed_service_defaults() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 new.projection:=new.projection||amux.service_defaults(new.environment_id);
 return new;
end $$;
create trigger seed_service_defaults before insert on amux.app_environment_runtime
 for each row execute function amux.seed_service_defaults();
update amux.app_environment_runtime set projection=projection||amux.service_defaults(environment_id);

-- One caller/target check for a provider operation. The caller cannot supply
-- projection fields such as endpoint, schema, credentials or deployment.
create function amux.environment_service(p_user uuid,p_app uuid,p_environment uuid,p_level text,p_patch jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare a amux.apps; e amux.app_environments; lvl text; r jsonb;
begin
 select * into a from amux.apps where id=p_app and multi_environment_enabled_at is not null for share;
 select * into e from amux.app_environments where id=p_environment and app_id=a.id and lifecycle='active' for update;
 select amux.effective_environment_role(x.id,a.id,e.id) into lvl from amux.actors x where x.team_id=a.team_id and x.user_id=p_user;
 if coalesce(lvl,'none')='none' then raise exception 'not_found' using errcode='PT404'; end if;
 if not coalesce(lvl='admin' or p_level='read' or (p_level='write' and lvl='write'),false)
   then raise exception 'forbidden' using errcode='PT403'; end if;
 if e.frozen or coalesce((select frozen from amux.app_environment_cutovers where app_id=a.id order by generation desc limit 1),false)
   or exists(select from amux.app_lifecycle_operations where app_id=a.id and status<>'succeeded')
   or exists(select from amux.app_environment_drains where app_id=a.id)
   or exists(select from amux.app_environment_operations where environment_id=e.id and kind='undeploy' and finished_at is null)
   then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
 if p_patch is not null then
   if jsonb_typeof(p_patch)<>'object' or p_patch-array['storage_bytes','storage_counted_at']<>'{}'::jsonb
      and (lvl<>'admin' or p_patch-array['storage_quota_bytes','auth_mode','auth_scope','auth_rules','auth_audience']<>'{}'::jsonb)
     then raise exception 'forbidden' using errcode='PT403'; end if;
   if p_patch ?| array['auth_mode','auth_scope','auth_rules','auth_audience'] then
     if e.protected or exists(select from amux.app_environment_operations where environment_id=e.id and finished_at is null)
       then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
     update amux.app_environments set session_version=session_version+1,binding_revision=binding_revision+1 where id=e.id;
   end if;
   update amux.app_environment_runtime set projection=projection||p_patch where environment_id=e.id;
 end if;
 select projection into strict r from amux.app_environment_runtime where environment_id=e.id;
 return jsonb_build_object('level',lvl,'projection',r||jsonb_build_object('environment_code',e.code),
    'resources',amux.read_app_environment_resources(a.id,e.id));
end $$;
revoke all on function amux.service_defaults(uuid), amux.seed_service_defaults(),
 amux.environment_service(uuid,uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function amux.environment_service(uuid,uuid,uuid,text,jsonb) to service_role;

-- Preserve existing A1 source-revision receipts. The old digest hashes the
-- full Cron row except the scheduler cursor. New ownership metadata must
-- not invalidate the digest or block a switch from shadow to active.
create or replace function amux.legacy_environment_inventory(p_app_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
-- The association comes from app_links. A contradictory dual-write
-- mirror or team outside the app org invalidates the source.
with links as not materialized (
  select l.app_id as id,l.team_id from amux.app_links l
    join amux.apps a on a.id=l.app_id and a.team_id=l.team_id
    join amux.teams t on t.id=l.team_id and t.oid=a.org_id
), routes as (
  select r.*,c.caller_app_id, p.id is not null and (c.caller_app_id is null or q.id is not null) as ready
    from amux.app_api_stage_one_routes r
    left join amux.app_api_stage_one_route_callers c on c.route_id=r.id
    left join links p on p.id=r.target_app_id and p.team_id=r.team_id
    left join links q on q.id=c.caller_app_id and q.team_id=r.team_id
    where r.target_app_id=$1 or c.caller_app_id=$1
), gateways as (
  select environment_id from routes
  union select environment_id from amux.app_api_callers where app_id=$1
  union select environment_id from amux.app_api_signing_keys where app_id=$1
  union select environment_id from amux.app_api_enrollments where app_id=$1
  union select environment_id from amux.app_api_direct_routes where target_app_id=$1
), jobs as (
  select id,environment_id,state,generation from amux.app_api_jobs
    where (app_id=$1 or environment_id in (select * from gateways)) and state in ('queued','running')
), copies as (
  select id,status,stage,source_app_id,target_app_id from amux.app_copy_jobs
    where $1 in (source_app_id,target_app_id) and status not in ('failed','succeeded')
), life as (
  select id,kind,status,in_flight,updated_at,started_at,snapshot->>'archiveAttemptId' as archive
    from amux.app_lifecycle_operations where app_id=$1
), data as (
  select jsonb_build_object(
    'appId',a.id,'visibility',a.visibility,'teamId',link.team_id,'orgId',a.org_id,'creator',a.created_by_user_id,
    'slug',a.slug,'appCode',a.app_code,'functionNamingMode',a.function_naming_mode,
    'codeDomain',a.uses_app_code_domain,'customDomain',a.custom_domain,'verifiedAt',a.custom_domain_verified_at,
    'type',a.type,'deployedType',a.deployed_type,'profile',a.infra_profile,'bucket',a.oss_bucket,
    'quota',a.storage_quota_bytes,'status',a.fc_status,'provision',a.provision_status,
    'fcFunctionName',a.fc_function_name,'region',a.fc_region,'endpoint',
      case when a.fc_endpoint ~ '^https?://[A-Za-z0-9.-]+/?$' then a.fc_endpoint
           when a.fc_endpoint is not null then 'invalid' end,
    'runtime',a.runtime,'attempt',a.deploy_attempt_id,'started',a.deploy_started_at,
    'git',a.deployed_revision,'artifact',a.artifact_verification->>'revision',
    'auth',a.auth_mode,'priorAuth',a.deployed_auth_mode,
    'policy',encode(sha256(convert_to(jsonb_build_array(a.auth_audience,a.auth_scope,a.auth_rules,a.oauth_app_id,a.oauth_client_id)::text,'UTF8')),'hex'),
    'variables',a.env_updated_at,'deployed',a.env_deployed_at,
    'hosted',f.auth_kind='gitea_deploy_key',
    'remote',case when f.remote_url ~ '^(https?://|ssh://git@|git@)[A-Za-z0-9.:-]+[/:][A-Za-z0-9_./-]+$'
      then f.remote_url when f.remote_url is not null then 'unreadable' end,
    'forgeUpdated',f.updated_at,
    'history',array(select to_jsonb(l) from life l order by started_at,id),
    'receipts',array(select jsonb_build_object('operation',operation_id,'attempt',attempt_id,
      'markerHash',encode(sha256(convert_to(provider_deploy_marker,'UTF8')),'hex'),
      'functionId',provider_function_id,'artifact',artifact_identity,'kind',artifact_kind,'revision',app_revision)
      from amux.app_api_stage_one_deploy_receipts where app_id=$1 order by operation_id),
    'credentials',array(select encode(sha256(convert_to(jsonb_build_array(kind,updated_at)::text,'UTF8')),'hex')
      from amux.app_secrets where app_id=$1 order by 1),
    'vars',array(select encode(sha256(convert_to(jsonb_build_array(key,is_secret,updated_at)::text,'UTF8')),'hex')
      from amux.app_env_vars where app_id=$1 order by 1),
    -- Claiming a job writes all three timestamps. Hash the remaining
    -- configuration so headers and body never leave the database.
    'cron',array(select jsonb_build_object('id',j.id,'enabled',j.enabled,'config',
      encode(sha256(convert_to((to_jsonb(j)-array['updated_at','last_run_at','next_run_at','environment_id'])::text,'UTF8')),'hex'))
      from amux.app_cron_jobs j where app_id=$1 order by j.id),
    'access',array(select jsonb_build_array(principal_user_id,principal_org_id,level,source,updated_at)
      from amux.app_grants where app_id=$1 order by 1),
    'members',array(select jsonb_build_array(x.id,x.user_id,x.team_id)
      from amux.actors x join amux.teams t on t.id=x.team_id where t.oid=a.org_id order by 1),
    'delegates',array(select jsonb_build_array(delegate_user_id,principal_user_id,source_agent_id)
      from amux.app_delegations where principal_user_id=a.created_by_user_id
      or principal_user_id in (select principal_user_id from amux.app_grants where app_id=$1) order by 1),
    'copies',array(select to_jsonb(c) from copies c order by id),
    'jobs',array(select to_jsonb(j) from jobs j order by id),
    'operations',array_remove(array[
      case when a.provision_status in ('seeding','pending') then 'initialize' end,
      case when a.fc_status in ('awaiting_build','building','deploying') or a.deploy_token is not null then 'deploy' end,
      case when a.fc_status='uninstalling' then 'uninstall' end,
      case when exists(select from copies) then 'copy' end,
      case when exists(select from life where in_flight) then 'callback' end,
      case when exists(select from life where status in ('pending','running')) then 'lease' end,
      case when exists(select from jobs) or exists(select from amux.app_api_key_jobs where app_id=$1)
        or exists(select from amux.app_api_enrollments where app_id=$1 and state in ('provisioning_key','waiting_projection','waiting_deploy','verifying'))
        then 'publish' end],null)
  ) || jsonb_build_object(
    'grants',array(select jsonb_build_object('gatewayId',e.id,
      'mappingsReady',not exists(select from routes where environment_id=e.id and not ready),
      'intended',array(select concat_ws('/',id,target_app_id,caller_app_id,enabled,version)
        from routes where environment_id=e.id order by 1),
      -- Preserve direct publication ACKs as opaque references. Never expand
      -- a callers_hash into assumed permissions or infer actual Kong traffic.
      'actual',array(select encode(sha256(convert_to(jsonb_build_array(generation,target_app_id,method,path,
        encode(callers_hash,'hex'),encode(target_hash,'hex'))::text,'UTF8')),'hex')
        from amux.app_api_direct_routes where environment_id=e.id and
        (target_app_id=$1 or target_app_id in (select target_app_id from routes where environment_id=e.id)) order by 1),
      'generation',e.generation,'applied',e.applied_generation)
      from amux.app_api_environments e where e.id in (select * from gateways) order by e.id),
    'identities',array(select jsonb_build_array(environment_id,id,credential_revision,deployed_revision,deployed_attempt_id)
      from amux.app_api_callers where app_id=$1 order by 1),
    'providers',array(select jsonb_build_array(environment_id,revision,deployed_revision,deployed_attempt_id)
      from amux.app_api_signing_keys where app_id=$1 order by 1),
    'enrollments',array(select jsonb_build_array(environment_id,role,version,revision,state,updated_at)
      from amux.app_api_enrollments where app_id=$1 order by 1)
  ) as body
  from amux.apps a join links link on link.id=a.id left join amux.app_forge_repos f on f.app_id=a.id where a.id=$1
)
select body || jsonb_build_object('revision',encode(sha256(convert_to(body::text,'UTF8')),'hex')) from data
$$;

-- Null is legacy only. Materialize the immutable initial FK when the app
-- becomes multi-environment. Never attach an old row to the new environment.
do $$
declare t text;
begin
 foreach t in array array['app_agent_sessions','app_actions','app_cron_jobs','app_cron_runs'] loop
   execute format('alter table amux.%I add column environment_id uuid,
     add foreign key(app_id,environment_id) references amux.app_environments(app_id,id) on delete cascade',t);
   execute format('update amux.%I s set environment_id=m.initial_environment_id from amux.app_environment_migrations m
     where m.app_id=s.app_id and m.phase=''active''
    and (%L not in (''app_cron_jobs'',''app_cron_runs'') or not coalesce((select frozen from amux.app_environment_cutovers
      where app_id=m.app_id order by generation desc limit 1),false))',t,t);
 end loop;
end $$;
alter table amux.app_agent_sessions drop constraint app_agent_sessions_pkey,
 add constraint main_session_scope unique nulls not distinct(app_id,environment_id);
alter table amux.app_actions drop constraint app_actions_app_id_user_id_client_id_key;
create unique index action_page_scope on amux.app_actions(app_id,environment_id,user_id,client_id)
 nulls not distinct where origin='page' and user_id is not null;
drop index amux.app_actions_server_client_idx;
create unique index action_server_scope on amux.app_actions(app_id,environment_id,client_id)
 nulls not distinct where origin='server';
alter table amux.app_cron_jobs add constraint job_scope unique(app_id,environment_id,id);
alter table amux.app_cron_runs add foreign key(app_id,environment_id,job_id)
 references amux.app_cron_jobs(app_id,environment_id,id) on delete cascade;

create function amux.attach_initial_services() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare t text;
begin
 if new.phase='active' then
   foreach t in array array['app_agent_sessions','app_actions','app_cron_jobs','app_cron_runs'] loop
     execute format('update amux.%I set environment_id=$1 where app_id=$2 and environment_id is null',t)
       using new.initial_environment_id,new.app_id;
   end loop;
 elsif tg_op='UPDATE' and old.phase='active' and new.phase='shadow'
     and new.cutover_generation=2 and new.initial_environment_id=old.initial_environment_id
     and exists(select from amux.apps where id=new.app_id and multi_environment_enabled_at is null) then
   -- Reverse only A1's first cutover, under switch_app_environment's table
   -- locks. Clear dependent runs before jobs to preserve the composite FK.
   foreach t in array array['app_cron_runs','app_cron_jobs','app_actions','app_agent_sessions'] loop
     execute format('update amux.%I set environment_id=null where app_id=$1 and environment_id=$2',t)
       using new.app_id,new.initial_environment_id;
   end loop;
 end if;
 return new;
end $$;
create trigger attach_initial_services after insert or update of phase on amux.app_environment_migrations
 for each row execute function amux.attach_initial_services();

-- An app frozen at migration time cannot accept a Cron configuration
-- update. Complete its deferred backfill before the first scoped operation.
create function amux.attach_deferred_jobs() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if new.multi_environment_enabled_at is not null and old.multi_environment_enabled_at is null then
   update amux.app_cron_jobs set environment_id=amux.initial_app_environment(new.id)
     where app_id=new.id and environment_id is null;
   update amux.app_cron_runs set environment_id=amux.initial_app_environment(new.id)
     where app_id=new.id and environment_id is null;
 end if;
 return new;
end $$;
revoke all on function amux.attach_deferred_jobs() from public,anon,authenticated,service_role;
create trigger attach_deferred_jobs after update of multi_environment_enabled_at on amux.apps
 for each row execute function amux.attach_deferred_jobs();

create function amux.service_owner() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare multi boolean; initial_id uuid;
begin
 select a.multi_environment_enabled_at is not null into multi from amux.apps a where id=new.app_id for share;
 select initial_environment_id into initial_id from amux.app_environment_migrations where app_id=new.app_id and phase='active';
 -- Only the nested A1 revert may release an existing initial binding.
 if tg_op='UPDATE' and not multi and pg_trigger_depth()>1 and old.app_id=new.app_id
    and new.environment_id is null and exists(select from amux.app_environment_migrations
      where app_id=new.app_id and phase='shadow' and cutover_generation=2 and initial_environment_id=old.environment_id)
    then return new; end if;
 if not multi and tg_table_name='app_cron_runs' then
    select environment_id into initial_id from amux.app_cron_jobs where id=new.job_id and app_id=new.app_id;
 end if;
 if not multi and new.environment_id is null then new.environment_id:=initial_id; end if;
 if (multi and new.environment_id is null) or (not multi and new.environment_id is distinct from initial_id)
    or (tg_op='UPDATE' and (old.app_id<>new.app_id or old.environment_id is not null and old.environment_id is distinct from new.environment_id))
   then raise exception 'invalid_service_owner' using errcode='23514'; end if;
 if multi and tg_table_name='app_cron_jobs' and tg_op='INSERT' then
    new.enabled:=false; new.next_run_at:=null;
 end if;
 return new;
end $$;
create function amux.visible_service(aid uuid,eid uuid,required_level text) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select from amux.apps a where a.id=aid and (a.multi_environment_enabled_at is null or exists(
   select from amux.actors x where x.team_id=a.team_id and x.user_id=auth.uid()
    and amux.effective_environment_role(x.id,aid,eid) in ('admin','write',required_level))))
$$;
revoke all on function amux.visible_service(uuid,uuid,text),amux.attach_initial_services(),amux.service_owner() from public,anon,authenticated;
grant execute on function amux.visible_service(uuid,uuid,text) to authenticated;
do $$
declare t text;
begin
 foreach t in array array['app_agent_sessions','app_actions','app_cron_jobs','app_cron_runs'] loop
   execute format('create trigger service_owner before insert or update of app_id,environment_id on amux.%I
     for each row execute function amux.service_owner()',t);
   execute format('create policy service_read on amux.%I as restrictive for select to authenticated
      using(amux.visible_service(app_id,environment_id,%L))',t,case when t='app_actions' then 'write' else 'read' end);
 end loop;
end $$;
-- A per-environment promotion must also work for reading and acknowledging
-- actions. The restrictive service_read policy still requires Write.
create policy scoped_action_writer on amux.app_actions for select to authenticated
 using (exists(select from amux.apps a where a.id=app_id and a.multi_environment_enabled_at is not null));
drop policy app_cron_jobs_manage on amux.app_cron_jobs;
create policy app_cron_jobs_manage on amux.app_cron_jobs for all to authenticated
 using (app_id in (select app_id from amux.caller_apps() where is_creator)
    and exists(select from amux.apps a where a.id=app_id and a.multi_environment_enabled_at is null))
 with check (app_id in (select app_id from amux.caller_apps() where is_creator)
    and exists(select from amux.apps a where a.id=app_id and a.multi_environment_enabled_at is null));

-- Durable dispatch identity is separate from the trimmed result history.
create table amux.environment_cron_claims(
 id uuid primary key default gen_random_uuid(),app_id uuid not null,environment_id uuid not null,job_id uuid not null,
 binding_revision bigint not null,deployment_id uuid not null,scheduled_at timestamptz,claimed_at timestamptz not null default now(),
 job_updated_at timestamptz not null, consumed_at timestamptz,
 unique(environment_id,job_id,scheduled_at),
 foreign key(app_id,environment_id,job_id) references amux.app_cron_jobs(app_id,environment_id,id) on delete cascade
);
alter table amux.environment_cron_claims enable row level security;
revoke all on amux.environment_cron_claims from public,anon,authenticated,service_role;
alter table amux.app_cron_runs add column claim_id uuid unique references amux.environment_cron_claims(id);

-- This read only selects candidates. Claim and consume both recheck the
-- live binding. Keep legacy schedules advancing even on failed executions.
create function amux.due_environment_cron(p_now timestamptz,p_limit integer)
returns setof amux.app_cron_jobs language sql stable security definer set search_path=pg_catalog as $$
 select j.* from amux.app_cron_jobs j join amux.apps a on a.id=j.app_id
 where j.enabled and j.next_run_at<=p_now and
   (a.multi_environment_enabled_at is null or
     (j.environment_id is not null and amux.runtime_entry(j.app_id,j.environment_id,null) is not null))
 order by j.next_run_at,j.id limit least(50,greatest(0,p_limit))
$$;
revoke all on function amux.due_environment_cron(timestamptz,integer) from public,anon,authenticated;
grant execute on function amux.due_environment_cron(timestamptz,integer) to service_role;

create function amux.claim_environment_cron(p_app uuid,p_environment uuid,p_job uuid,p_due timestamptz,p_next timestamptz,p_user uuid default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare j amux.app_cron_jobs; e amux.app_environments; c uuid; entry jsonb;
begin
 select * into e from amux.app_environments where id=p_environment and app_id=p_app for share;
 select * into j from amux.app_cron_jobs where id=p_job and app_id=p_app and environment_id=p_environment for update;
 if not found or e.id is null then return null; end if;
 if not exists(select from amux.apps where id=p_app and multi_environment_enabled_at is not null) then
    return jsonb_build_object('legacy',true);
 end if;
 if p_due is null and not exists(select from amux.actors x join amux.apps a on a.team_id=x.team_id
     where x.user_id=p_user and a.id=p_app and amux.effective_environment_role(x.id,p_app,e.id)='admin')
   then return null; end if;
 entry:=amux.runtime_entry(p_app,e.id,null);
 if entry is null or e.current_deployment_id is null or (e.protected and p_due is null) then return null; end if;
 if p_due is not null then
   if not j.enabled or j.next_run_at is distinct from p_due or p_due>now() or p_next<=p_due then return null; end if;
   update amux.app_cron_jobs set next_run_at=p_next,last_run_at=now(),updated_at=now() where id=j.id returning * into j;
 end if;
 insert into amux.environment_cron_claims(app_id,environment_id,job_id,binding_revision,deployment_id,scheduled_at,job_updated_at)
 values(p_app,e.id,j.id,e.binding_revision,e.current_deployment_id,p_due,j.updated_at) on conflict do nothing returning id into c;
 if c is null then return null; end if;
 return jsonb_build_object('claimId',c,'job',to_jsonb(j),'entry',entry,'revision',e.binding_revision::text);
end $$;
create function amux.consume_environment_cron(p_claim uuid,p_app uuid,p_environment uuid,p_job uuid)
returns boolean language sql security definer set search_path=pg_catalog as $$
 with consumed as (
   update amux.environment_cron_claims c set consumed_at=now()
   from amux.app_cron_jobs j,amux.app_environments e
   where c.id=p_claim and c.app_id=p_app and c.environment_id=p_environment and c.job_id=p_job
     and j.id=c.job_id and j.updated_at=c.job_updated_at and c.consumed_at is null and c.claimed_at>now()-interval '1 minute'
     and e.id=c.environment_id and e.current_deployment_id=c.deployment_id and e.binding_revision=c.binding_revision
     and amux.runtime_entry(p_app,e.id,null) is not null returning c.id
 ) select exists(select from consumed)
$$;
revoke all on function amux.claim_environment_cron(uuid,uuid,uuid,timestamptz,timestamptz,uuid),
 amux.consume_environment_cron(uuid,uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function amux.claim_environment_cron(uuid,uuid,uuid,timestamptz,timestamptz,uuid),
 amux.consume_environment_cron(uuid,uuid,uuid,uuid) to service_role;

-- Immutable session history survives main-session reassignment.
create table amux.action_session_scopes (
 session_id uuid primary key references amux.sessions(id) on delete cascade,
 app_id uuid not null,environment_id uuid not null,
 foreign key(app_id,environment_id) references amux.app_environments(app_id,id) on delete cascade
);
alter table amux.action_session_scopes enable row level security;
revoke all on amux.action_session_scopes from public,anon,authenticated,service_role;
insert into amux.action_session_scopes
 select session_id,app_id,environment_id from amux.app_agent_sessions where environment_id is not null
 union select session_id,app_id,environment_id from amux.app_actions where environment_id is not null;

create function amux.check_action_scope(aid uuid,eid uuid,required_level text) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
declare a amux.apps; initial_id uuid;
begin
 select * into a from amux.apps where id=aid for share;
 if a.multi_environment_enabled_at is null then
   select initial_environment_id into initial_id from amux.app_environment_migrations where app_id=aid and phase='active';
   if eid is not null and eid is distinct from initial_id then raise exception 'not_found' using errcode='P0002'; end if;
   return initial_id;
 end if;
 if eid is null then raise exception 'app_environment_required' using errcode='PT409'; end if;
 perform from amux.app_environments where app_id=aid and id=eid and lifecycle='active' and not frozen for share;
 if not found or exists(select from amux.app_environment_drains where app_id=aid)
    then raise exception 'not_found' using errcode='P0002'; end if;
 if required_level='runtime' then
   if amux.runtime_entry(aid,eid,null) is null then raise exception 'not_found' using errcode='P0002'; end if;
 elsif not exists(select from amux.actors x where x.team_id=a.team_id and x.user_id=auth.uid()
    and amux.effective_environment_role(x.id,aid,eid) in ('admin',required_level)) then
   raise exception 'forbidden' using errcode='42501';
 end if;
 return eid;
end $$;

create function amux.valid_action_session(aid uuid,eid uuid,sid uuid,agent uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select from amux.apps a where a.id=aid and (a.multi_environment_enabled_at is null or (
   exists(select from amux.sessions s where s.id=sid and s.team_id=a.team_id and (s.app_id is null or s.app_id=aid))
   and exists(select from amux.session_participants where session_id=sid and actor_id=agent)
   and amux.effective_environment_role(agent,aid,eid) in ('write','admin')
   and not exists(select from amux.session_participants p where p.session_id=sid
     and amux.effective_environment_role(p.actor_id,aid,eid) not in ('write','admin'))
   and not exists(select from amux.action_session_scopes where session_id=sid and (app_id,environment_id)<>(aid,eid))
   and not exists(select from amux.app_actions where session_id=sid and environment_id is distinct from eid))))
$$;
revoke all on function amux.check_action_scope(uuid,uuid,text),amux.valid_action_session(uuid,uuid,uuid,uuid)
 from public,anon,authenticated,service_role;

create function amux.scoped_app_agent_enable(p_environment uuid,
  p_app_id         uuid,
  p_session_id     uuid,
  p_agent_actor_id uuid,
  p_worktree_path  text default null
)
returns amux.app_agent_sessions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid      uuid := auth.uid();
  v_session  amux.sessions;
  v_agent    amux.actors;
  v_row      amux.app_agent_sessions;
begin
  p_environment:=amux.check_action_scope(p_app_id,p_environment,'admin');
  if v_uid is null then
    raise exception 'not signed in' using errcode = '42501';
  end if;
  if not exists(select from amux.apps where id=p_app_id and multi_environment_enabled_at is not null)
    and (select level from amux.caller_app_access(p_app_id)) is distinct from 'admin' then
    raise exception 'enabling the main session needs admin on the app' using errcode = '42501';
  end if;

  select * into v_session from amux.sessions where id = p_session_id for update;
  if not found then
    raise exception 'session not found' using errcode = 'P0002';
  end if;
  if v_session.app_id is not null and v_session.app_id <> p_app_id then
    raise exception 'session belongs to another app' using errcode = '23505';
  end if;

  select * into v_agent from amux.actors where id = p_agent_actor_id;
  if not found or v_agent.actor_type <> 'agent' then
    raise exception 'agent actor not found' using errcode = 'P0002';
  end if;
  if v_agent.team_id <> v_session.team_id then
    raise exception 'agent and session are in different teams' using errcode = '22023';
  end if;
  if not exists (
    select 1 from amux.session_participants
     where session_id = p_session_id and actor_id = p_agent_actor_id
  ) then
    raise exception 'the agent is not a participant of the session' using errcode = '22023';
  end if;
  -- The caller must be in the session too: the main session shows every
  -- visitor's actions, so only people already in it may point an app at it.
  if not exists (
    select 1 from amux.session_participants sp
      join amux.actors a on a.id = sp.actor_id
     where sp.session_id = p_session_id and a.user_id = v_uid
  ) then
    raise exception 'you are not a participant of the session' using errcode = '42501';
  end if;

  if not amux.valid_action_session(p_app_id,p_environment,p_session_id,p_agent_actor_id) then
    raise exception 'invalid action session' using errcode='42501';
  end if;
  if p_environment is not null then
    insert into amux.action_session_scopes values(p_session_id,p_app_id,p_environment) on conflict do nothing;
  end if;
  update amux.sessions set app_id = p_app_id where id = p_session_id and app_id is null;

  insert into amux.app_agent_sessions as s
    (environment_id, app_id, session_id, agent_actor_id, enabled, worktree_path, created_by_user_id)
  values
    (p_environment, p_app_id, p_session_id, p_agent_actor_id, true, p_worktree_path, v_uid)
  on conflict on constraint main_session_scope do update
     set session_id     = excluded.session_id,
         agent_actor_id = excluded.agent_actor_id,
         enabled        = true,
         worktree_path  = coalesce(excluded.worktree_path, s.worktree_path),
         updated_at     = now()
  returning * into v_row;
  return v_row;
end;
$$;
revoke all on function amux.scoped_app_agent_enable(uuid,uuid,uuid,uuid,text) from public,anon,authenticated;
grant execute on function amux.scoped_app_agent_enable(uuid,uuid,uuid,uuid,text) to authenticated,service_role;

create or replace function amux.app_agent_enable(
  p_app_id         uuid,
  p_session_id     uuid,
  p_agent_actor_id uuid,
  p_worktree_path  text default null
)
returns amux.app_agent_sessions
language sql security definer set search_path=pg_catalog as $$
 select * from amux.scoped_app_agent_enable(null,p_app_id,p_session_id,p_agent_actor_id,p_worktree_path)
$$;

create function amux.scoped_app_agent_disable(p_environment uuid,p_app_id uuid)
returns amux.app_agent_sessions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row amux.app_agent_sessions;
begin
  p_environment:=amux.check_action_scope(p_app_id,p_environment,'admin');
  if not exists(select from amux.apps where id=p_app_id and multi_environment_enabled_at is not null)
    and (select level from amux.caller_app_access(p_app_id)) is distinct from 'admin' then
    raise exception 'disabling the main session needs admin on the app' using errcode = '42501';
  end if;
  update amux.app_agent_sessions
     set enabled = false, updated_at = now()
   where app_id = p_app_id and environment_id is not distinct from p_environment
  returning * into v_row;
  if not found then
    raise exception 'the app has no main session' using errcode = 'P0002';
  end if;
  return v_row;
end;
$$;
revoke all on function amux.scoped_app_agent_disable(uuid,uuid) from public,anon,authenticated;
grant execute on function amux.scoped_app_agent_disable(uuid,uuid) to authenticated,service_role;

create or replace function amux.app_agent_disable(p_app_id uuid)
returns amux.app_agent_sessions
language sql security definer set search_path=pg_catalog as $$
 select * from amux.scoped_app_agent_disable(null,p_app_id)
$$;

create function amux.scoped_post_app_action(p_environment uuid,
  p_app_id         uuid,
  p_user_id        uuid,
  p_user_email     text,
  p_name           text,
  p_data           jsonb,
  p_client_id      text,
  p_page           text default null,
  p_page_revision  text default null,
  p_gesture_age_ms integer default null
)
returns table (action jsonb, message jsonb, outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_main     amux.app_agent_sessions;
  v_app      amux.apps;
  v_team_id  uuid;
  v_existing amux.app_actions;
  v_action   amux.app_actions;
  v_msg      amux.messages;
  v_today    integer;
  v_meta     jsonb;
begin
  p_environment:=amux.check_action_scope(p_app_id,p_environment,'runtime');
  perform pg_advisory_xact_lock(hashtextextended('app_actions:' || coalesce(p_environment,p_app_id)::text, 0));
  select * into v_existing from amux.app_actions
   where app_id = p_app_id and environment_id is not distinct from p_environment and user_id = p_user_id and client_id = p_client_id;
  if found then
    return query select to_jsonb(v_existing), null::jsonb, 'duplicate'::text;
    return;
  end if;

  select * into v_main from amux.app_agent_sessions where app_id = p_app_id and environment_id is not distinct from p_environment for share;
  if not found then
    return query select null::jsonb, null::jsonb, 'no_main_session'::text;
    return;
  end if;
  if not v_main.enabled or not amux.valid_action_session(p_app_id,p_environment,v_main.session_id,v_main.agent_actor_id) then
    return query select null::jsonb, null::jsonb, 'agent_disabled'::text;
    return;
  end if;

  -- Serialise the cap check per app so concurrent posts cannot overshoot it.
  select count(*) into v_today from amux.app_actions
   where app_id = p_app_id and environment_id is not distinct from p_environment and created_at >= date_trunc('day', now());
  if v_today >= v_main.daily_action_cap then
    return query select null::jsonb, null::jsonb, 'daily_cap'::text;
    return;
  end if;

  select * into v_app from amux.apps where id = p_app_id;
  if v_app.multi_environment_enabled_at is not null then v_app:=amux.runtime_app(p_app_id,p_environment); end if;
  select team_id into v_team_id from amux.sessions where id = v_main.session_id;

  insert into amux.app_actions
    (environment_id, app_id, session_id, user_id, user_email, name, data, client_id,
     page, page_revision, deploy_revision, gesture_age_ms)
  values
    (p_environment, p_app_id, v_main.session_id, p_user_id, p_user_email, p_name,
     coalesce(p_data, '{}'::jsonb), p_client_id, p_page, p_page_revision,
     v_app.deployed_revision, p_gesture_age_ms)
  returning * into v_action;

  v_meta := jsonb_build_object(
    'app_action', jsonb_build_object(
      'id', v_action.id,
      'appId', p_app_id, 'appEnvironmentId',p_environment,
      'appName', v_app.name,
      'name', p_name,
      'data', v_action.data,
      'userId', p_user_id,
      'userEmail', p_user_email,
      'page', p_page,
      'pageRevision', p_page_revision,
      'deployRevision', v_action.deploy_revision,
      'gestureAgeMs', p_gesture_age_ms
    ),
    'mention_actor_ids', jsonb_build_array(v_main.agent_actor_id)
  );

  insert into amux.messages (team_id, session_id, sender_actor_id, kind, content, metadata)
  values (
    v_team_id, v_main.session_id, null, 'app_action',
    format('[App 动作] %s · %s · 来自 %s', v_app.name, p_name, coalesce(p_user_email, p_user_id::text)),
    v_meta
  )
  returning * into v_msg;

  update amux.app_actions set message_id = v_msg.id where id = v_action.id
  returning * into v_action;

  return query select to_jsonb(v_action), to_jsonb(v_msg), 'created'::text;
end;
$$;
revoke all on function amux.scoped_post_app_action(uuid,uuid,uuid,text,text,jsonb,text,text,text,integer) from public,anon,authenticated;
grant execute on function amux.scoped_post_app_action(uuid,uuid,uuid,text,text,jsonb,text,text,text,integer) to service_role;

create or replace function amux.post_app_action(
  p_app_id         uuid,
  p_user_id        uuid,
  p_user_email     text,
  p_name           text,
  p_data           jsonb,
  p_client_id      text,
  p_page           text default null,
  p_page_revision  text default null,
  p_gesture_age_ms integer default null
)
returns table (action jsonb, message jsonb, outcome text)
language sql security definer set search_path=pg_catalog as $$
 select * from amux.scoped_post_app_action(null,p_app_id,p_user_id,p_user_email,p_name,p_data,p_client_id,p_page,p_page_revision,p_gesture_age_ms)
$$;

create function amux.scoped_ack_app_action(p_environment uuid,
  p_app_id    uuid,
  p_action_id uuid,
  p_status    text,
  p_reply     text default null,
  p_result    jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row amux.app_actions;
begin
  p_environment:=amux.check_action_scope(p_app_id,p_environment,'write');
  if not exists(select from amux.apps where id=p_app_id and multi_environment_enabled_at is not null)
    and coalesce((select level from amux.caller_app_access(p_app_id)), '') not in ('write', 'admin') then
    raise exception 'acknowledging an action needs write on the app' using errcode = '42501';
  end if;
  if p_status not in ('delivered', 'done', 'failed') then
    raise exception 'status must be delivered, done or failed' using errcode = '22023';
  end if;

  select * into v_row from amux.app_actions
   where id = p_action_id and app_id = p_app_id and environment_id is not distinct from p_environment
   for update;
  if not found then
    raise exception 'action not found' using errcode = 'P0002';
  end if;
  if amux.app_action_effective_status(v_row.status, v_row.created_at) in ('done', 'failed', 'expired') then
    raise exception 'action is already %', amux.app_action_effective_status(v_row.status, v_row.created_at)
      using errcode = '55000';
  end if;

  update amux.app_actions
     set status      = p_status,
         reply       = coalesce(p_reply, reply),
         result      = coalesce(p_result, result),
         updated_at  = now(),
         finished_at = case when p_status in ('done', 'failed') then now() else null end
   where id = p_action_id
  returning * into v_row;

  return to_jsonb(v_row)
         || jsonb_build_object('status', amux.app_action_effective_status(v_row.status, v_row.created_at));
end;
$$;
revoke all on function amux.scoped_ack_app_action(uuid,uuid,uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function amux.scoped_ack_app_action(uuid,uuid,uuid,text,text,jsonb) to authenticated,service_role;

create or replace function amux.ack_app_action(
  p_app_id    uuid,
  p_action_id uuid,
  p_status    text,
  p_reply     text default null,
  p_result    jsonb default null
)
returns jsonb
language sql security definer set search_path=pg_catalog as $$
 select * from amux.scoped_ack_app_action(null,p_app_id,p_action_id,p_status,p_reply,p_result)
$$;

create function amux.scoped_app_agent_set_server_actions(p_environment uuid,p_app_id uuid, p_enabled boolean)
returns amux.app_agent_sessions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row amux.app_agent_sessions;
begin
  p_environment:=amux.check_action_scope(p_app_id,p_environment,'admin');
  if not exists(select from amux.apps where id=p_app_id and multi_environment_enabled_at is not null)
    and (select level from amux.caller_app_access(p_app_id)) is distinct from 'admin' then
    raise exception 'changing server actions needs admin on the app' using errcode = '42501';
  end if;
  update amux.app_agent_sessions
     set server_actions_enabled = p_enabled, updated_at = now()
   where app_id = p_app_id and environment_id is not distinct from p_environment
  returning * into v_row;
  if not found then
    raise exception 'the app has no main session' using errcode = 'P0002';
  end if;
  return v_row;
end;
$$;
revoke all on function amux.scoped_app_agent_set_server_actions(uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function amux.scoped_app_agent_set_server_actions(uuid,uuid,boolean) to authenticated,service_role;

create or replace function amux.app_agent_set_server_actions(p_app_id uuid, p_enabled boolean)
returns amux.app_agent_sessions
language sql security definer set search_path=pg_catalog as $$
 select * from amux.scoped_app_agent_set_server_actions(null,p_app_id,p_enabled)
$$;

create function amux.scoped_post_app_server_action(p_environment uuid,
  p_app_id        uuid,
  p_name          text,
  p_data          jsonb,
  p_client_id     text,
  p_subject_ref   text default null,
  p_subject_label text default null
)
returns table (action jsonb, message jsonb, outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_main     amux.app_agent_sessions;
  v_app      amux.apps;
  v_team_id  uuid;
  v_existing amux.app_actions;
  v_action   amux.app_actions;
  v_msg      amux.messages;
  v_today    integer;
  v_meta     jsonb;
  v_who      text;
begin
  p_environment:=amux.check_action_scope(p_app_id,p_environment,'runtime');
  perform pg_advisory_xact_lock(hashtextextended('app_actions:' || coalesce(p_environment,p_app_id)::text, 0));
  select * into v_existing from amux.app_actions
   where app_id = p_app_id and environment_id is not distinct from p_environment and origin = 'server' and client_id = p_client_id;
  if found then
    return query select to_jsonb(v_existing), null::jsonb, 'duplicate'::text;
    return;
  end if;

  select * into v_main from amux.app_agent_sessions where app_id = p_app_id and environment_id is not distinct from p_environment for share;
  if not found then
    return query select null::jsonb, null::jsonb, 'no_main_session'::text;
    return;
  end if;
  if not v_main.enabled or not amux.valid_action_session(p_app_id,p_environment,v_main.session_id,v_main.agent_actor_id) then
    return query select null::jsonb, null::jsonb, 'agent_disabled'::text;
    return;
  end if;
  if not v_main.server_actions_enabled then
    return query select null::jsonb, null::jsonb, 'server_actions_off'::text;
    return;
  end if;

  -- The daily cap counts both origins, under the same lock as page actions.
  select count(*) into v_today from amux.app_actions
   where app_id = p_app_id and environment_id is not distinct from p_environment and created_at >= date_trunc('day', now());
  if v_today >= v_main.daily_action_cap then
    return query select null::jsonb, null::jsonb, 'daily_cap'::text;
    return;
  end if;

  select * into v_app from amux.apps where id = p_app_id;
  if v_app.multi_environment_enabled_at is not null then v_app:=amux.runtime_app(p_app_id,p_environment); end if;
  select team_id into v_team_id from amux.sessions where id = v_main.session_id;

  insert into amux.app_actions
    (environment_id, app_id, session_id, origin, user_id, subject_ref, subject_label,
     name, data, client_id, deploy_revision)
  values
    (p_environment, p_app_id, v_main.session_id, 'server', null, p_subject_ref, p_subject_label,
     p_name, coalesce(p_data, '{}'::jsonb), p_client_id, v_app.deployed_revision)
  returning * into v_action;

  v_meta := jsonb_build_object(
    'app_action', jsonb_build_object(
      'id', v_action.id,
      'appId', p_app_id, 'appEnvironmentId',p_environment,
      'appName', v_app.name,
      'origin', 'server',
      'name', p_name,
      'data', v_action.data,
      'subject', jsonb_build_object('ref', p_subject_ref, 'label', p_subject_label),
      'deployRevision', v_action.deploy_revision
    ),
    'mention_actor_ids', jsonb_build_array(v_main.agent_actor_id)
  );

  v_who := coalesce(nullif(p_subject_label, ''), nullif(p_subject_ref, ''));
  insert into amux.messages (team_id, session_id, sender_actor_id, kind, content, metadata)
  values (
    v_team_id, v_main.session_id, null, 'app_action',
    case
      when v_who is null then format('[App 动作 · 后端] %s · %s', v_app.name, p_name)
      else format('[App 动作 · 后端] %s · %s · %s（App 声明）', v_app.name, p_name, v_who)
    end,
    v_meta
  )
  returning * into v_msg;

  update amux.app_actions set message_id = v_msg.id where id = v_action.id
  returning * into v_action;

  return query select to_jsonb(v_action), to_jsonb(v_msg), 'created'::text;
end;
$$;
revoke all on function amux.scoped_post_app_server_action(uuid,uuid,text,jsonb,text,text,text) from public,anon,authenticated;
grant execute on function amux.scoped_post_app_server_action(uuid,uuid,text,jsonb,text,text,text) to service_role;

create or replace function amux.post_app_server_action(
  p_app_id        uuid,
  p_name          text,
  p_data          jsonb,
  p_client_id     text,
  p_subject_ref   text default null,
  p_subject_label text default null
)
returns table (action jsonb, message jsonb, outcome text)
language sql security definer set search_path=pg_catalog as $$
 select * from amux.scoped_post_app_server_action(null,p_app_id,p_name,p_data,p_client_id,p_subject_ref,p_subject_label)
$$;

create function amux.scoped_get_app_server_action(p_environment uuid,p_app_id uuid, p_action_id uuid)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select jsonb_build_object(
           'id', a.id,
           'name', a.name,
           'status', amux.app_action_effective_status(a.status, a.created_at),
           'reply', a.reply,
           'result', a.result,
           'subjectRef', a.subject_ref,
           'createdAt', a.created_at,
           'finishedAt', a.finished_at
         )
    from amux.app_actions a
   where a.id = p_action_id and a.app_id = p_app_id and a.environment_id is not distinct from amux.check_action_scope(p_app_id,p_environment,'runtime') and a.origin = 'server'
$$;
revoke all on function amux.scoped_get_app_server_action(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function amux.scoped_get_app_server_action(uuid,uuid,uuid) to service_role;

create or replace function amux.get_app_server_action(p_app_id uuid, p_action_id uuid)
returns jsonb
language sql security definer set search_path=pg_catalog as $$
 select * from amux.scoped_get_app_server_action(null,p_app_id,p_action_id)
$$;

create function amux.scoped_get_app_action_for_visitor(p_environment uuid,
  p_app_id    uuid,
  p_action_id uuid,
  p_user_id   uuid
)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select jsonb_build_object(
           'id', a.id,
           'name', a.name,
           'status', amux.app_action_effective_status(a.status, a.created_at),
           'reply', a.reply,
           'result', a.result,
           'createdAt', a.created_at,
           'finishedAt', a.finished_at
         )
    from amux.app_actions a
   where a.id = p_action_id and a.app_id = p_app_id and a.environment_id is not distinct from amux.check_action_scope(p_app_id,p_environment,'runtime') and a.user_id = p_user_id
     and a.origin = 'page'
$$;
revoke all on function amux.scoped_get_app_action_for_visitor(uuid,uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function amux.scoped_get_app_action_for_visitor(uuid,uuid,uuid,uuid) to service_role;

create or replace function amux.get_app_action_for_visitor(
  p_app_id    uuid,
  p_action_id uuid,
  p_user_id   uuid
)
returns jsonb
language sql security definer set search_path=pg_catalog as $$
 select * from amux.scoped_get_app_action_for_visitor(null,p_app_id,p_action_id,p_user_id)
$$;

create or replace function amux.runtime_entry(p_app uuid,p_environment uuid,p_user uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select jsonb_build_object('id',a.id,'app_environment_id',e.id,'initial_environment_id',m.initial_environment_id,
    'code',e.code,'session_version',e.session_version::text,'multi',a.multi_environment_enabled_at is not null,
    'function_naming_mode',a.function_naming_mode,'fc_function_name',a.fc_function_name,
    'fc_status',a.fc_status,'fc_endpoint',a.fc_endpoint,'infra_profile',a.infra_profile,
    'uses_app_code_domain',a.uses_app_code_domain,'app_code',a.app_code,'slug',a.slug,
    'custom_domain',case when e.id=m.initial_environment_id then source.custom_domain end,
    'custom_domain_verified_at',case when e.id=m.initial_environment_id then source.custom_domain_verified_at end,
    'storage_quota_bytes',a.storage_quota_bytes,'org_id',a.org_id,'auth_mode',a.auth_mode,'auth_audience',a.auth_audience,'auth_scope',a.auth_scope,'auth_rules',a.auth_rules)
  from amux.app_environment_migrations m join amux.app_environments e on e.app_id=m.app_id
    and e.id=coalesce(p_environment,m.initial_environment_id)
    join amux.apps source on source.id=m.app_id
    cross join lateral amux.runtime_app(m.app_id,e.id) a
  where m.app_id=p_app and m.phase='active' and a.id=p_app and e.lifecycle='active' and not e.frozen
    and a.fc_status in ('live','awaiting_build','building','deploying','deploy_error') and nullif(a.fc_endpoint,'') is not null
    and (a.multi_environment_enabled_at is null or (e.current_deployment_id is not null
      and exists(select from amux.app_environment_bindings b where b.environment_id=e.id and b.purpose='function'
        and b.evidence->>'functionName'=a.fc_function_name)))
    and not coalesce((select frozen from amux.app_environment_cutovers where app_id=a.id order by generation desc limit 1),false)
    and not exists(select from amux.app_environment_drains where app_id=a.id)
    and not exists(select from amux.app_environment_operations where environment_id=e.id and kind='undeploy' and finished_at is null)
    and not exists(select from amux.app_lifecycle_operations where app_id=a.id and kind in ('undeploy','delete') and status<>'succeeded')
    and (p_user is null or e.id=m.initial_environment_id or exists(
      select from amux.actors x join amux.members u on u.id=x.id and u.status='active'
      where x.team_id=a.team_id and x.user_id=p_user and amux.effective_environment_role(x.id,a.id,e.id)<>'none'))
$$;

-- Never turn a service-role existence check into authority for a later job
-- mutation. The role, owner, quota and row version are checked under lock.
create function amux.manage_environment_cron(p_user uuid,p_app uuid,p_environment uuid,p_job uuid,p_action text,p_fields jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare j amux.app_cron_jobs; f amux.app_cron_jobs;
begin
 perform amux.environment_service(p_user,p_app,p_environment,'admin',null);
 if exists(select from amux.app_environments where id=p_environment and protected)
   then raise exception 'protected_environment' using errcode='PT409'; end if;
 if p_action='delete' then
   delete from amux.app_cron_jobs where app_id=p_app and environment_id=p_environment and id=p_job returning * into j;
   if not found then return null; end if;
   return to_jsonb(j);
 end if;
 f:=jsonb_populate_record(null::amux.app_cron_jobs,p_fields);
 if p_action='create' then
   if (select count(*) from amux.app_cron_jobs where app_id=p_app and environment_id=p_environment)>=20 then
     raise exception 'cron_quota' using errcode='22023';
   end if;
   insert into amux.app_cron_jobs(app_id,environment_id,created_by_user_id,name,enabled,schedule_expr,timezone,method,path,headers,body,timeout_ms)
     values(p_app,p_environment,p_user,f.name,false,f.schedule_expr,f.timezone,f.method,f.path,f.headers,f.body,f.timeout_ms)
     returning * into j;
 elsif p_action='update' then
   update amux.app_cron_jobs set name=f.name,enabled=f.enabled,schedule_expr=f.schedule_expr,timezone=f.timezone,
      method=f.method,path=f.path,headers=f.headers,body=f.body,timeout_ms=f.timeout_ms,next_run_at=f.next_run_at,updated_at=clock_timestamp()
     where app_id=p_app and environment_id=p_environment and id=p_job and updated_at=f.updated_at returning * into j;
   if not found then raise exception 'cron_changed' using errcode='PT409'; end if;
 else raise exception 'invalid_action' using errcode='22023';
 end if;
 return to_jsonb(j);
end $$;
revoke all on function amux.manage_environment_cron(uuid,uuid,uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function amux.manage_environment_cron(uuid,uuid,uuid,uuid,text,jsonb) to service_role;
