-- Pin the provider and repository at the START of JIT freeze. Failed
-- revocations may retry only against the same immutable identity. Never
-- adopt a repository first observed by the permanent cleanup worker.
alter table amux.app_recycle_batches add column repository_provider text, add column repository_id text;
drop function amux.confirm_recycle_git_freeze(uuid,uuid);
create function amux.confirm_recycle_git_freeze(p_app uuid,p_batch uuid,p_provider text,p_repository text,p_confirm boolean)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
begin
 if not coalesce(p_provider ~ '^https?://[[:alnum:].:_-]+(/[[:alnum:]._~-]+)*$'
   and p_repository ~ '^[1-9][0-9]{0,18}$' and p_confirm is not null,false) then return false; end if;
 perform from amux.apps where id=p_app and recycle_batch_id=p_batch for update;
 if not found or not exists(select from amux.app_forge_repos where app_id=p_app and auth_kind='gitea_deploy_key')
   then return false; end if;
 update amux.app_recycle_batches set repository_provider=p_provider,repository_id=p_repository,
    git_freeze_pending=git_freeze_pending and not p_confirm
   where id=p_batch and app_id=p_app and environment_id is null and state='recycled'
    and ((not p_confirm and git_freeze_pending and repository_id is null and repository_provider is null)
      or (repository_provider,repository_id)=(p_provider,p_repository));
 return found;
end $$;
revoke all on function amux.confirm_recycle_git_freeze(uuid,uuid,text,text,boolean) from public,anon,authenticated;
grant execute on function amux.confirm_recycle_git_freeze(uuid,uuid,text,text,boolean) to service_role;

-- Only explicit B1 recycle receipts can enter this queue. Never claim an
-- app-wide A1 operation, nor infer ownership from a name or a default.
create table amux.app_environment_purges (
 batch_id uuid primary key references amux.app_recycle_batches(id),
 operation_id uuid unique not null default gen_random_uuid(),
 last_claimed_at timestamptz, pages bigint not null default 0, owner uuid, lease_until timestamptz, revision text not null,
 steps jsonb not null default '{}', in_flight text, failed_step text,
 attempts integer not null default 0, finishing xid8, completed_at timestamptz
);
alter table amux.app_environment_purges enable row level security;
revoke all on amux.app_environment_purges from public,anon,authenticated,service_role;
grant select on amux.app_environment_purges to service_role;

-- A private, transaction-local capability. A service caller cannot set it
-- through a GUC or use the worker lease as permission for a table DELETE.
create function amux.purge_finishing(aid uuid,eid uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select from amux.app_environment_purges j join amux.app_recycle_batches b on b.id=j.batch_id
   where b.app_id=aid and b.state='purging' and j.finishing=pg_current_xact_id_if_assigned()
     and case when eid is null then b.environment_id is null else b.prior ? eid::text end)
$$;
revoke all on function amux.purge_finishing(uuid,uuid) from public,anon,authenticated,service_role;

-- Keep the permanent A1 identity FK and globally unique code. Null names
-- are excluded from normal lookups and never consume a registration slot.
alter table amux.app_environments alter column name drop not null,
 drop constraint app_environments_app_id_name_key,
 add check(name is not null or lifecycle='purged');
create unique index live_environment_name on amux.app_environments(app_id,name) where lifecycle<>'purged';

create function amux.prevent_tombstone_reuse() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if tg_table_name='app_environment_runtime' then
   if exists(select from amux.app_environments where id=new.environment_id and lifecycle='purged') then return null; end if;
 elsif old.lifecycle='purged' and (new.lifecycle<>'purged' or new.name is distinct from old.name
   or new.branch is distinct from old.branch or new.current_deployment_id is not null or new.latest_attempt_id is not null) then
   raise exception 'purged_environment' using errcode='55000';
 end if;
 return new;
end $$;
revoke all on function amux.prevent_tombstone_reuse() from public,anon,authenticated,service_role;
create trigger no_reseed before insert on amux.app_environment_runtime for each row execute function amux.prevent_tombstone_reuse();
create trigger no_reactivate before update on amux.app_environments for each row execute function amux.prevent_tombstone_reuse();

create or replace function amux.entry_session_active(p_environment uuid,p_session text,p_logout boolean)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
begin
 if not exists(select from amux.app_environments where id=p_environment and lifecycle='active' and not frozen)
   then return false; end if;
 if p_logout then
   delete from amux.app_environment_logouts where expires_at<now();
   insert into amux.app_environment_logouts values(p_environment,p_session,now()+interval '8 days') on conflict do nothing;
   return false;
 end if;
 return not exists(select from amux.app_environment_logouts where environment_id=p_environment and session_id=p_session);
end $$;

create or replace function amux.guard_uninstall_secret() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='DELETE' and old.app_environment_id is not null and old.revoked_at is not null
    and not starts_with(old.kind,'app_api_caller:') and amux.purge_finishing(old.app_id,old.app_environment_id)
    then return old; end if;
  if tg_op='INSERT' then
    if exists(select from amux.app_secret_retirements where secret_id=new.id)
      or exists(select from amux.app_environment_operations where environment_id=new.app_environment_id
        and kind='undeploy' and finished_at is null) then
      raise exception 'invalid_runtime_secret' using errcode='55000';
    end if;
    return new;
  end if;
  if old.app_environment_id is not null and not starts_with(old.kind,'app_api_caller:')
    and exists(select from amux.apps where id=old.app_id)
    and not exists(
      select from amux.app_secret_retirements r join amux.app_environment_operations o on o.id=r.operation_id
      join amux.app_environments e on e.id=o.environment_id and e.generation=o.generation
      where o.kind='undeploy' and o.state='succeeded' and o.finished_at is not null
        and o.app_id=r.app_id and o.environment_id=r.environment_id
        and (r.secret_id,r.app_id,r.environment_id,r.kind,r.credential_revision,r.suspended_at)
          =(old.id,old.app_id,old.app_environment_id,old.kind,old.credential_revision,old.revoked_at)
        and r.retired_at is null and old.kind in ('database_password','action_token','storage_token','cron_signing_key')
    ) then raise exception 'runtime_secret_still_owned' using errcode='55000'; end if;
  return old;
end $$;

create or replace function amux.guard_initial_variables() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='DELETE' and amux.purge_finishing(old.app_id,amux.initial_app_environment(old.app_id))
    then return old; end if;
  perform from amux.apps where id in (old.app_id,new.app_id) order by id for no key update nowait;
  if exists(select from amux.apps where id in (old.app_id,new.app_id) and multi_environment_enabled_at is not null) then
    raise exception 'retired_variable_writer' using errcode='PT409';
  end if;
  return coalesce(new,old);
end $$;

-- Preserve A1 projection fencing verbatim after the two private B1
-- transaction checks. A lease, a batch or a GUC alone grants no bypass.
create or replace function amux.guard_environment_projection() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; o amux.app_lifecycle_operations; published boolean;
begin
  if old.multi_environment_enabled_at is not null then
    if tg_op='DELETE' and old.recycle_batch_id is not null and amux.purge_finishing(old.id,null) then return old; end if;
    if tg_op='UPDATE' and amux.purge_finishing(old.id,amux.initial_app_environment(old.id)) then return new; end if;
  end if;
  -- Changing only display defaults never redirects a lifecycle operation.
  if tg_op='UPDATE' and (to_jsonb(old)-'default_environment_id'-'default_work_environment_id')
     = (to_jsonb(new)-'default_environment_id'-'default_work_environment_id') then return new; end if;
  e:=amux.lock_initial_environment(old.id);
  if e.id is null then return coalesce(new,old); end if;
  select * into o from amux.app_lifecycle_operations where app_id=old.id and environment_id=e.id
    and generation=e.generation and status<>'succeeded';
  if tg_op='DELETE' then
    if o.kind is distinct from 'delete' or not o.in_flight or o.status<>'running' or e.current_deployment_id is not null then
      raise exception 'lifecycle_conflict' using errcode='55000';
    end if;
    return old;
  end if;
  if new.copy_deployment_pending is distinct from old.copy_deployment_pending and o.id is not null then
    raise exception 'lifecycle_conflict' using errcode='55000';
  end if;
  if row(new.fc_status,new.deploy_token,new.deploy_attempt_id,new.fc_function_name,new.fc_region,new.fc_endpoint,
    new.deployed_revision,new.git_commit_sha,new.runtime,new.start_spec,new.artifact_verification,new.deployed_auth_mode,
    new.deployed_type,new.env_deployed_at,new.deploy_started_at,new.deploy_use_app_code_domain,new.uses_app_code_domain)
    is not distinct from
    row(old.fc_status,old.deploy_token,old.deploy_attempt_id,old.fc_function_name,old.fc_region,old.fc_endpoint,
    old.deployed_revision,old.git_commit_sha,old.runtime,old.start_spec,old.artifact_verification,old.deployed_auth_mode,
    old.deployed_type,old.env_deployed_at,old.deploy_started_at,old.deploy_use_app_code_domain,old.uses_app_code_domain)
  then return new; end if;
  published:=row(new.deployed_revision,new.git_commit_sha,new.runtime,new.start_spec,new.artifact_verification,
    new.deployed_auth_mode,new.deployed_type,new.env_deployed_at,new.uses_app_code_domain) is distinct from
    row(old.deployed_revision,old.git_commit_sha,old.runtime,old.start_spec,old.artifact_verification,
    old.deployed_auth_mode,old.deployed_type,old.env_deployed_at,old.uses_app_code_domain);
  if not published and new.fc_status in ('uninstalling','uninstall_failed','uninstalled') and new.deploy_token is null
    and row(new.fc_region,new.fc_function_name,new.deploy_attempt_id) is not distinct from row(old.fc_region,old.fc_function_name,old.deploy_attempt_id)
    and (new.fc_endpoint is null or new.fc_endpoint is not distinct from old.fc_endpoint)
    and (o.kind='undeploy' or (new.fc_status='uninstalled' and exists(
      select from amux.app_lifecycle_operations where environment_id=e.id and generation=e.generation
      and kind='undeploy' and status='succeeded' and old.fc_status='uninstalling'))) then return new; end if;
  if not published and new.fc_endpoint is not distinct from old.fc_endpoint and old.deploy_token is null
    and new.deploy_token is not null and new.fc_status is not distinct from old.fc_status
    and new.deploy_attempt_id=e.latest_attempt_id and exists(select from amux.app_environment_deployments
      where id=e.latest_attempt_id and generation=e.generation and status='pending')
  then return new; end if;
  if o.kind='deploy' and o.attempt_id=e.latest_attempt_id and o.token=old.deploy_token and
     o.attempt_id=old.deploy_attempt_id and o.attempt_id=new.deploy_attempt_id then
    if o.result_hash is not null and new.deploy_token is null and new.fc_status in ('live','deploy_error') then return new; end if;
    if not published and new.fc_endpoint is not distinct from old.fc_endpoint
       and (new.fc_status='awaiting_build' or row(old.fc_function_name,old.fc_region) is not distinct from row(new.fc_function_name,new.fc_region)) then
      if new.deploy_token is null and exists(select from amux.app_environment_deployments
          where id=o.attempt_id and status='cancelled') then return new; end if;
      if not o.reserved and not o.in_flight then
        if new.fc_status='deploy_error' and new.deploy_token is null then
          update amux.app_environment_deployments set status='failed',finished_at=clock_timestamp(),error_code='build_failed'
            where id=o.attempt_id;
          return new;
        end if;
        -- Keep the short reservation lease through upload credential minting.
        -- An abandoned start can be reclaimed, a late handle cannot publish.
        if new.deploy_token=o.token and new.fc_status='awaiting_build'
          and coalesce(old.fc_status,'not_deployed') in ('not_deployed','live','deploy_error','uninstalled') then
          perform amux.assert_environment_fence(old.id,e.id,o.id,e.generation);
          update amux.app_lifecycle_operations set lease_until=null where id=o.id;
          return new;
        end if;
        if new.deploy_token=o.token and new.fc_status='building' and old.fc_status='awaiting_build' then return new; end if;
        if new.deploy_token=o.token and new.fc_status='deploying' and old.fc_status in ('awaiting_build','building') then
          perform amux.assert_environment_fence(old.id,e.id,o.id,e.generation);
          update amux.app_lifecycle_operations set in_flight=true,updated_at=clock_timestamp() where id=o.id;
          return new;
        end if;
      end if;
    end if;
  end if;
  raise exception 'stale_environment_operation' using errcode='55000';
end $$;

-- Freeze physical ownership throughout the retention window. A service
-- writer cannot attach a new binding to a tombstone or repoint the old one.
create function amux.freeze_purge_bindings() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments;
begin
 if tg_op<>'DELETE' and new.purpose in ('storage','artifact') and exists(
     select from amux.app_environment_bindings x join amux.app_environments v on v.id=x.environment_id
     where v.lifecycle in ('recycled','purging') and x.resource_locator=new.resource_locator
       and (starts_with(new.subpath,x.subpath) or starts_with(x.subpath,new.subpath))) then
   raise exception 'reserved_storage' using errcode='55000';
 end if;
 for e in select * from amux.app_environments where id in (new.environment_id,old.environment_id)
     order by id for share nowait loop
   if e.lifecycle in ('recycled','purging','purged') and
     not (tg_op='DELETE' and amux.purge_finishing(e.app_id,e.id)) then
     raise exception 'frozen_environment_binding' using errcode='55000';
   end if;
 end loop;
 return coalesce(new,old);
end $$;
revoke all on function amux.freeze_purge_bindings() from public,anon,authenticated,service_role;
create trigger freeze_purge_bindings before insert or update or delete on amux.app_environment_bindings
  for each row execute function amux.freeze_purge_bindings();

-- The app and target rows are already locked. Never temporarily set them
-- active to read the retired deployment. Serialize bigint identities as text.
create function amux.purge_manifest(b amux.app_recycle_batches) returns jsonb
language sql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
 select jsonb_build_object('appId',a.id,'batchId',b.id,'environmentId',b.environment_id,
   'oauth',case when b.environment_id is null then a.oauth_client_id end,
   'repository',case when b.environment_id is null then (select jsonb_build_object('remote',f.remote_url,
     'provider',b.repository_provider,'id',b.repository_id,
     'hosted',f.auth_kind is not distinct from 'gitea_deploy_key') from amux.app_forge_repos f where f.app_id=a.id) end,
   'targets',(select jsonb_agg(jsonb_build_object(
     'environmentId',e.id,'initial',e.id=m.initial_environment_id,'generation',e.generation::text,'code',e.code,
     'currentDeploymentId',e.current_deployment_id,'uninstallId',r.projection#>>'{undeploy_operation,id}',
     'status',r.projection->>'fc_status','app',jsonb_build_object(
       'id',a.id,'org_id',a.org_id,'slug',a.slug,'app_code',a.app_code,'infra_profile',a.infra_profile,
       'function_naming_mode',r.projection->>'function_naming_mode','fc_function_name',r.projection->>'fc_function_name',
       'fc_region',r.projection->>'fc_region','oss_bucket',a.oss_bucket),
     'bindings',coalesce((select jsonb_agg((to_jsonb(x)-'credential_ref')||jsonb_build_object('generation',x.generation::text)
       order by x.id) from amux.app_environment_bindings x where x.environment_id=e.id),'[]'::jsonb)
   ) order by e.id) from amux.app_environments e join amux.app_environment_runtime r on r.environment_id=e.id
     where e.app_id=a.id and e.recycle_batch_id=b.id))
 from amux.apps a join amux.app_environment_migrations m on m.app_id=a.id and m.phase='active' where a.id=b.app_id
$$;
revoke all on function amux.purge_manifest(amux.app_recycle_batches) from public,anon,authenticated,service_role;

create function amux.finish_environment_purge(b amux.app_recycle_batches) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare eid uuid; wid uuid; stamp timestamptz:=clock_timestamp();
begin
 update amux.app_environment_purges set finishing=pg_current_xact_id() where batch_id=b.id;
 if b.environment_id is null then
   select workspace_id into wid from amux.app_links where app_id=b.app_id for update;
   update amux.workspaces set archived=true,updated_at=stamp where id=wid;
   update amux.sessions set archived_at=stamp,updated_at=stamp where archived_at is null and
     (id in (select session_id from amux.session_participants where workspace_id=wid)
      or id in (select session_id from amux.app_agent_sessions where app_id=b.app_id));
 end if;
 for eid in select id from amux.app_environments where app_id=b.app_id and recycle_batch_id=b.id order by id loop
   delete from amux.app_cron_jobs where environment_id=eid;
   delete from amux.app_actions where environment_id=eid;
   delete from amux.app_agent_sessions where environment_id=eid;
   delete from amux.app_environment_logouts where environment_id=eid;
   delete from amux.app_environment_permissions where app_environment_id=eid;
   delete from amux.app_environment_variables where environment_id=eid;
   if eid=amux.initial_app_environment(b.app_id) then
     delete from amux.app_env_vars where app_id=b.app_id;
     update amux.app_environment_migrations set checkpoint='{}' where app_id=b.app_id;
     if b.environment_id is not null then
       update amux.apps set fc_status='not_deployed',fc_function_name=null,fc_region=null,fc_endpoint=null,
         deployed_revision=null,git_commit_sha=null,start_spec=null,artifact_verification=null,deployed_auth_mode=null,
         deployed_type=null,env_deployed_at=null,deploy_started_at=null,deploy_token=null,deploy_attempt_id=null,
         custom_domain=null,custom_domain_token=null,custom_domain_verified_at=null,undeploy_operation=null
         where id=b.app_id;
     end if;
   end if;
   delete from amux.app_secrets where app_id=b.app_id and app_environment_id=eid;
   update amux.app_secret_retirements set retired_at=stamp where environment_id=eid and retired_at is null;
   update amux.app_environments set latest_attempt_id=null,desired_config_ref=null where id=eid;
   delete from amux.app_environment_operations where environment_id=eid;
   delete from amux.app_lifecycle_operations where environment_id=eid;
   delete from amux.app_environment_deployments where environment_id=eid;
   delete from amux.app_environment_bindings where environment_id=eid;
   delete from amux.app_environment_runtime where environment_id=eid;
   update amux.app_environment_registrations set request='{}',remote='{}' where environment_id=eid;
   if b.environment_id is not null then
     update amux.app_environments set name=null,branch=null,lifecycle='purged',recycle_batch_id=null where id=eid;
   end if;
 end loop;
 if b.environment_id is null then
   delete from amux.apps where id=b.app_id and recycle_batch_id=b.id;
   if not found then raise exception 'stale_batch' using errcode='55000'; end if;
 end if;
 update amux.app_recycle_batches set state='purged' where id=b.id;
 update amux.app_environment_purges set finishing=null,completed_at=stamp,owner=null,lease_until=null where batch_id=b.id;
end $$;
revoke all on function amux.finish_environment_purge(amux.app_recycle_batches) from public,anon,authenticated,service_role;

create function amux.environment_purge(p_action text,p_input jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog set timezone='UTC' as $$
declare
 a amux.apps; b amux.app_recycle_batches; j amux.app_environment_purges;
 manifest jsonb; digest text; next_step text; stamp timestamptz;
begin
 if p_action='list' then
   -- One candidate per pilot, oldest claim first across processes. The
   -- actual claim still locks the app and re-evaluates every condition.
   return (select coalesce(jsonb_agg(app_id order by last_seen nulls first,app_id),'[]') from (
     select r.app_id,min(q.last_claimed_at) last_seen from amux.app_recycle_batches r
       left join amux.app_environment_purges q on q.batch_id=r.id
       where p_input->'apps' ? r.app_id::text and not r.git_freeze_pending
         and (r.state='purging' or (r.state='recycled' and r.purge_after<=clock_timestamp()))
         and r.deleted_at<=clock_timestamp()-interval '2 hours'
         and (q.lease_until is null or q.lease_until<=clock_timestamp())
       group by r.app_id) eligible);
 end if;
 select * into a from amux.apps where id=(p_input->>'appId')::uuid and multi_environment_enabled_at is not null for update;
 if not found then return null; end if;
 stamp:=clock_timestamp();
 if p_action='claim' then
   -- STS lasts one hour and staged PUTs last 30 minutes. Include a second
   -- hour for outstanding issuers and skew, even for early confirmations.
   select r.* into b from amux.app_recycle_batches r left join amux.app_environment_purges q on q.batch_id=r.id
     where r.app_id=a.id and not r.git_freeze_pending and r.deleted_at<=stamp-interval '2 hours'
       and (r.state='purging' or (r.state='recycled' and r.purge_after<=stamp))
       and (q.lease_until is null or q.lease_until<=stamp)
       and (r.environment_id is not null or not exists(select from amux.app_environments
         where app_id=a.id and lifecycle<>'purged' and recycle_batch_id is distinct from r.id))
     order by q.attempts nulls first,r.purge_after,r.id limit 1 for update of r;
   if not found then return null; end if;
 else
   select * into strict b from amux.app_recycle_batches where id=(p_input->>'batchId')::uuid
     and app_id=a.id and state='purging' and not git_freeze_pending for update;
 end if;
 perform from amux.app_environments where app_id=a.id and recycle_batch_id=b.id order by id for update;
 if not found or not exists(select from amux.app_secret_mode where singleton and enabled for share)
   or (select frozen from amux.app_environment_cutovers where app_id=a.id order by generation desc limit 1)
   or (b.environment_id is null and (a.recycle_batch_id is distinct from b.id
     or ((b.repository_provider is null or b.repository_id is null) and exists(select from amux.app_forge_repos
       where app_id=a.id and auth_kind='gitea_deploy_key'))
     or not exists(select from amux.app_environment_drains where app_id=a.id and operation_id=b.id)
     or exists(select from amux.app_environments where app_id=a.id and lifecycle<>'purged' and recycle_batch_id is distinct from b.id)
     or exists(select from amux.app_forge_repos f join amux.app_forge_repos other on other.app_id<>f.app_id
       and (lower(other.remote_url)=lower(f.remote_url) or
         lower(other.remote_url) ~ ('/tc-app-'||a.id::text||'([.]git)?/?$')) where f.app_id=a.id and f.auth_kind='gitea_deploy_key')
     or exists(select from amux.apps where id<>a.id and oauth_client_id=a.oauth_client_id)))
   or (b.environment_id is not null and (b.environment_id in (a.default_environment_id,a.default_work_environment_id)
     or b.prior is distinct from jsonb_build_object(b.environment_id::text,b.prior->b.environment_id::text)))
   or exists(select from amux.environment_gateway_dependencies where app_id=a.id)
   or exists(select from amux.app_environment_gateways where app_id=a.id)
   or exists(select from amux.app_api_direct_routes where target_app_id=a.id)
   or exists(select from amux.app_api_requests where a.id in (caller_app_id,target_app_id) and status='pending')
   or exists(select from amux.environment_confirmations(a.id) where status='pending' and expires_at>stamp)
   or exists(select from amux.app_environment_references where app_id=a.id and b.prior ? environment_id::text)
   or exists(select from amux.app_lifecycle_operations where app_id=a.id and status<>'succeeded')
   or exists(select from amux.app_copy_jobs where a.id in (source_app_id,target_app_id) and status not in ('failed','succeeded'))
   or exists(select from amux.app_environment_operations where app_id=a.id and b.prior ? environment_id::text and finished_at is null)
   or exists(select from amux.app_environment_registrations where app_id=a.id
      and (state='sending' or (state='pending' and pending_until>stamp)))
   or exists(select from amux.app_secrets where app_id=a.id and b.prior ? app_environment_id::text
      and (revoked_at is null or starts_with(kind,'app_api_caller:')))
   or exists(select from amux.app_cron_jobs where app_id=a.id and b.prior ? environment_id::text and (enabled or next_run_at is not null))
   or exists(select from amux.app_environment_deployments where b.prior ? environment_id::text and status in ('pending','running'))
   or exists(select from amux.app_environment_bindings x where b.prior ? x.environment_id::text
      and (x.purpose in ('trigger','function','endpoint') or (x.purpose in ('storage','artifact') and exists(
        select from amux.app_environment_bindings y where y.id<>x.id and y.resource_locator=x.resource_locator
          and (starts_with(y.subpath,x.subpath) or starts_with(x.subpath,y.subpath))))))
   or exists(select from amux.app_environments where recycle_batch_id=b.id and
      (app_id<>a.id or not (b.prior ? id::text)))
   or b.prior is distinct from (select jsonb_object_agg(e.id::text,r.projection->>'fc_status')
     from amux.app_environments e join amux.app_environment_runtime r on r.environment_id=e.id
     where e.app_id=a.id and e.recycle_batch_id=b.id and e.lifecycle=b.state and not e.frozen and not e.protected
       and e.current_deployment_id is null and r.projection->>'fc_endpoint' is null and r.projection->>'env_deployed_at' is null)
   then raise exception 'unverified_purge' using errcode='55000'; end if;
 if b.state='recycled' then
   update amux.app_recycle_batches set state='purging' where id=b.id returning * into b;
   update amux.app_environments set lifecycle='purging' where app_id=a.id and recycle_batch_id=b.id;
 end if;
 manifest:=amux.purge_manifest(b);
 if manifest is null then raise exception 'missing_manifest' using errcode='55000'; end if;
 digest:=encode(sha256(convert_to(manifest::text||amux.recycle_revision(b),'UTF8')),'hex');
 if p_action='claim' then
   insert into amux.app_environment_purges(batch_id,revision) values(b.id,digest) on conflict do nothing;
   update amux.app_environment_purges set owner=gen_random_uuid(),lease_until=stamp+interval '2 minutes',
     last_claimed_at=stamp,steps=steps-'verify',attempts=attempts+1,in_flight=null where batch_id=b.id and revision=digest returning * into strict j;
   return manifest||jsonb_build_object('owner',j.owner,'operationId',j.operation_id,'steps',j.steps);
 end if;
 select * into j from amux.app_environment_purges where batch_id=b.id and revision=digest
   and owner=(p_input->>'owner')::uuid and operation_id=(p_input->>'operationId')::uuid and lease_until>stamp for update;
 if not found or p_input->'environmentId' is distinct from manifest->'environmentId' then
   raise exception 'stale_purge' using errcode='55000'; end if;
 select x into next_step from unnest(array['identity','database','objects','repository','verify']) x
   where not (j.steps ? x) limit 1;
 if p_action='invalid' and p_input->>'step'='manifest' and j.in_flight is null then
   -- Neither the pilot nor an expired lease can resolve identity drift.
   -- Keep this receipt visible for operator reconciliation.
   update amux.app_environment_purges set failed_step='manifest',owner=null,lease_until='infinity'
     where batch_id=b.id;
 elsif p_action='finish' and next_step is null and j.in_flight is null then
   perform amux.finish_environment_purge(b);
 elsif p_action='failed' and next_step is null and p_input->>'step'='finish' then
   update amux.app_environment_purges set failed_step='finish',owner=null,lease_until=stamp+interval '2 minutes'
     where batch_id=b.id;
 elsif next_step is null or next_step is distinct from p_input->>'step' then
   raise exception 'wrong_purge_step' using errcode='55000';
 elsif p_action='start' and j.in_flight is null then
   update amux.app_environment_purges set in_flight=next_step,lease_until=stamp+interval '2 minutes' where batch_id=b.id;
 elsif p_action='page' and j.in_flight='objects' and next_step='objects' then
   -- The deleted page itself advances the object-store prefix. Never
   -- persist keys, tokens or obsolete version cursors from a deleted page.
   update amux.app_environment_purges set pages=pages+1,in_flight=null,owner=null,
     lease_until=null,failed_step=null where batch_id=b.id;
 elsif p_action='complete' and j.in_flight=next_step then
   update amux.app_environment_purges set steps=steps||jsonb_build_object(next_step,stamp),in_flight=null,failed_step=null
     where batch_id=b.id;
 elsif p_action in ('failed','yield','retained') then
   update amux.app_environment_purges set in_flight=null,owner=null,
     lease_until=case when p_action='retained' then stamp+interval '1 hour'
       when p_action='failed' then stamp+interval '2 minutes'*least(j.attempts,15) end,
     failed_step=case when p_action='retained' then 'retained' when p_action='failed' then next_step end where batch_id=b.id;
 else raise exception 'invalid_purge' using errcode='55000'; end if;
 return 'true';
end $$;
revoke all on function amux.environment_purge(text,jsonb) from public,anon,authenticated;
grant execute on function amux.environment_purge(text,jsonb) to service_role;
