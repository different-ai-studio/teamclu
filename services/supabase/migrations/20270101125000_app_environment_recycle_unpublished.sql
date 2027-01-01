-- Same-owner databases install normally. In split-owner Hangzhou Dev, the
-- original owner installs this file atomically before the runner records it.
-- The runner only accepts all three pinned definitions with the DDL window closed.
do $install_recycle$
declare
  legacy_owner oid:=to_regrole('teamclu_platform_admin');
  migration_owner oid:=to_regrole('teamclu_migration_owner');
  targets oid[]:=array['amux.environment_recycle(uuid,uuid,uuid,text,jsonb)'::regprocedure,
    'amux.guard_environment_writer()'::regprocedure,'amux.purge_manifest(amux.app_recycle_batches)'::regprocedure];
  before_hashes constant text[]:=array[
    '2d9244375932e8e35d7379fceba17c2096dc2f032b7d7030da16d4659c860674',
    'b16d767f0cc06e3cd04380687a5f21385ac8d7c73aa4db00d3296409a1009170',
    'ad08154c1c8e8a52684e8e812583cb38830310f75d4c660b9bcc67ab14168b9f'];
  after_hashes constant text[]:=array[
    '085c8b38879c551c9da589d98398b7fa957d8f96842922f527c465260ae91443',
    '712d37a621ee5a3f2d3de924fb55c856342d76a9e16b0f98b7458d3c51f1437e',
    '39b03669106969eb79d11a2f75573bd6482f29beb530e8eed1c76c2daf61ed9d'];
  owner_install boolean:=current_user::regrole=legacy_owner and migration_owner is not null;
  verify_only boolean:=current_user::regrole=migration_owner and exists(
    select from pg_catalog.pg_proc where oid=any(targets) and proowner<>migration_owner);
  prior_search_path text:=current_setting('search_path');
  idx integer;
  routine pg_catalog.pg_proc;
  digest text;
begin
  if owner_install or verify_only then
    perform set_config('search_path','pg_catalog',true);
    if has_schema_privilege(legacy_owner,'amux','CREATE') is distinct from owner_install then
      raise exception 'Unexpected B1 recycle owner DDL window' using errcode='42501';
    end if;
    for idx in 1..cardinality(targets) loop
      select * into strict routine from pg_catalog.pg_proc where oid=targets[idx];
      if routine.proowner is distinct from legacy_owner or not routine.prosecdef
        or cardinality(routine.proacl) is distinct from (case when idx=1 then 3 else 2 end)
        or exists(select from aclexplode(routine.proacl) a where a.grantor<>legacy_owner
          or (a.grantee not in (legacy_owner,migration_owner) and (idx<>1 or a.grantee<>'service_role'::regrole))
          or a.privilege_type<>'EXECUTE' or a.is_grantable)
        or not has_function_privilege(migration_owner,routine.oid,'EXECUTE')
        or has_function_privilege('service_role',routine.oid,'EXECUTE') is distinct from (idx=1)
        or has_function_privilege('anon',routine.oid,'EXECUTE')
        or has_function_privilege('authenticated',routine.oid,'EXECUTE') then
        raise exception 'Unexpected ownership or ACL for %',targets[idx]::regprocedure using errcode='42501';
      end if;
      digest:=encode(sha256(convert_to(pg_get_functiondef(routine.oid),'UTF8')),'hex');
      if digest<>after_hashes[idx] and (verify_only or digest<>before_hashes[idx]) then
        raise exception 'B1 recycle definition does not match for %',targets[idx]::regprocedure using errcode='55000';
      end if;
    end loop;
    if verify_only then
      perform set_config('search_path',prior_search_path,true);
      return;
    end if;
  end if;

create or replace function amux.environment_recycle(p_user uuid,p_app uuid,p_environment uuid,p_action text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  a amux.apps;
  e amux.app_environments;
  b amux.app_recycle_batches;
  actor uuid;
  rights record;
  role_name text;
  runtime jsonb;
  prior jsonb:='{}';
  whole boolean:=p_environment is null;
  existing uuid;
  revision text;
  stamp timestamptz;
  next_state text;
begin
  select * into a from amux.apps where id=p_app for update;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  if a.multi_environment_enabled_at is null then
    if whole and p_action='delete' then return '{"legacy":true}'; end if;
    raise exception 'not_found' using errcode='PT404';
  end if;
  if p_action is null or p_action not in ('delete','restore','purge') or p_input ? 'legacySelector'
    then raise exception 'invalid_target' using errcode='PT400'; end if;
  perform from amux.app_environment_migrations where app_id=a.id and phase='active' for share;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  select x.id into actor from amux.actors x where x.team_id=a.team_id and x.user_id=p_user
    and (exists(select from amux.members m where m.id=x.id and m.status='active' for share)
      or exists(select from amux.agents g where g.id=x.id and g.status='active' for share)) for share;
  select * into rights from amux.app_access_for_user(a.id,p_user);
  if actor is null or not found then raise exception 'not_found' using errcode='PT404'; end if;
  perform from amux.app_environments where app_id=a.id and (whole or id=p_environment)
    and lifecycle<>'purged' order by id for update;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  -- Business roles intentionally resolve to none while recycled. A direct
  -- admin must still satisfy current overrides, even on an earlier batch.
  for e in select * from amux.app_environments where app_id=a.id and (whole or id=p_environment)
      and lifecycle<>'purged' order by id loop
    role_name:=coalesce((select level from amux.app_environment_permissions
      where app_id=a.id and app_environment_id=e.id and member_id=actor),
      case when rights.is_creator then 'admin' else amux.environment_member_level(a.id,actor,p_user) end,'none');
    if role_name='none' and not whole then raise exception 'not_found' using errcode='PT404'; end if;
    if rights.level<>'admin' or rights.delegated or role_name<>'admin' or
      (not rights.is_creator and amux.environment_member_level(a.id,actor,p_user) is distinct from 'admin') then
      raise exception 'forbidden' using errcode='PT403';
    end if;
    if e.frozen or e.protected or e.lifecycle not in ('active','recycled')
        or (e.lifecycle='active')<>(e.recycle_batch_id is null) then
      raise exception 'target_conflict' using errcode='PT409';
    end if;
  end loop;
  if whole then existing:=a.recycle_batch_id;
  else
    if a.recycle_batch_id is not null or exists(select from amux.app_environment_drains where app_id=a.id)
      then raise exception 'app_frozen' using errcode='PT409'; end if;
    existing:=e.recycle_batch_id;
  end if;
  if not exists(select from amux.app_secret_mode where singleton and enabled for share)
    or (select frozen from amux.app_environment_cutovers where app_id=a.id order by generation desc limit 1 for share)
    or exists(select from amux.environment_gateway_dependencies where app_id=a.id)
    or exists(select from amux.app_environment_gateways where app_id=a.id)
    or exists(select from amux.app_api_direct_routes where target_app_id=a.id)
    or exists(select from amux.app_api_requests where a.id in (caller_app_id,target_app_id) and status='pending')
    or exists(select from amux.app_api_confirmations where status='pending' and expires_at>clock_timestamp()
      and a.id::text in (app_id::text,preview->>'targetAppId',preview->>'callerAppId'))
    or exists(select from amux.app_actions where app_id=a.id and (whole or environment_id=p_environment)
      and amux.app_action_effective_status(status,created_at) in ('queued','delivered'))
    or exists(select from amux.app_environment_references where app_id=a.id and (whole or environment_id=p_environment))
    or exists(select from amux.app_lifecycle_operations where app_id=a.id and status<>'succeeded')
    or exists(select from amux.app_copy_jobs where a.id in (source_app_id,target_app_id) and status not in ('failed','succeeded'))
    or exists(select from amux.app_environment_operations where app_id=a.id and (whole or environment_id=p_environment) and finished_at is null)
    or exists(select from amux.app_environment_registrations where app_id=a.id
      and (state='sending' or (state='pending' and pending_until>clock_timestamp())))
    then raise exception 'lifecycle_conflict' using errcode='PT409'; end if;

  if existing is null then
    if p_action<>'delete' then raise exception 'no_batch' using errcode='PT409'; end if;
    if not whole and (p_environment in (a.default_environment_id,a.default_work_environment_id)
      or not exists(select from amux.app_environments where app_id=a.id and id<>p_environment and lifecycle='active' and not frozen))
      then raise exception 'default_or_last' using errcode='PT409'; end if;
    b.id:=gen_random_uuid();
    if whole and not amux.drain_environment_operations(a.id,b.id,false) then
      raise exception 'busy' using errcode='PT409';
    end if;
    for e in select * from amux.app_environments where app_id=a.id and lifecycle='active'
        and (whole or id=p_environment) order by id loop
      select projection into runtime from amux.app_environment_runtime where environment_id=e.id for update;
      if not found or e.current_deployment_id is not null or runtime->>'fc_endpoint' is not null
        or runtime->>'env_deployed_at' is not null
        or exists(select from amux.app_environment_bindings where environment_id=e.id and purpose in ('trigger','function','endpoint'))
        or exists(select from amux.app_environment_deployments where environment_id=e.id and status in ('pending','running'))
        or exists(select from amux.app_secrets where app_environment_id=e.id and revoked_at is null
          and kind in ('action_token','storage_token','database_password','cron_signing_key'))
        or exists(select from amux.app_cron_jobs where environment_id=e.id and (enabled or next_run_at is not null))
        then raise exception 'runtime_present' using errcode='PT409'; end if;
      -- The initial projection can inherit a null status from amux.apps.
      -- Use the same residue checks and retain the original value in the batch.
      if runtime->>'fc_status'='not_deployed' or runtime->'fc_status'='null'::jsonb then
        if runtime->>'start_spec' is not null or runtime->>'fc_function_name' is not null or a.copy_deployment_pending
          or exists(select from amux.app_environment_deployments where environment_id=e.id and status='succeeded')
          or exists(select from amux.app_environment_bindings where environment_id=e.id and purpose in ('database','role','schema'))
          then raise exception 'unverified_residue' using errcode='PT409'; end if;
      elsif runtime->>'fc_status' is distinct from 'uninstalled'
        or runtime#>>'{undeploy_operation,status}' is distinct from 'succeeded' then
        raise exception 'uninstall_required' using errcode='PT409';
      end if;
      prior:=prior||jsonb_build_object(e.id::text,runtime->>'fc_status');
    end loop;
    if prior='{}' then raise exception 'no_active_target' using errcode='PT409'; end if;
    stamp:=clock_timestamp();
    insert into amux.app_recycle_batches(id,app_id,environment_id,deleted_by,deleted_at,purge_after,state,prior)
      values(b.id,a.id,p_environment,actor,stamp,stamp+interval '720 hours','recycled',prior) returning * into b;
    update amux.app_environments set lifecycle='recycled',recycle_batch_id=b.id,session_version=session_version+1
      where app_id=a.id and b.prior ? id::text;
    if whole then update amux.apps set recycle_batch_id=b.id where id=a.id; end if;
  else
    select * into b from amux.app_recycle_batches where id=existing and app_id=a.id
      and environment_id is not distinct from p_environment and state='recycled' for update;
    if not found or (whole and not exists(select from amux.app_environment_drains where app_id=a.id and operation_id=b.id))
      or b.prior is distinct from (select jsonb_object_agg(v.id::text,r.projection->>'fc_status')
        from amux.app_environments v join amux.app_environment_runtime r on r.environment_id=v.id
        where v.app_id=a.id and v.recycle_batch_id=b.id and v.lifecycle='recycled') then
      raise exception 'invalid_batch' using errcode='PT409';
    end if;
  end if;
  revision:=amux.recycle_revision(b);
  next_state:='recycled';
  if p_action<>'delete' then
    if b.purge_after<=clock_timestamp() then raise exception 'expired' using errcode='PT409'; end if;
    if p_action='purge' then
      if p_input->>'operationId' is distinct from b.id::text or p_input->>'revision' is distinct from revision
        then raise exception 'stale_confirmation' using errcode='PT409'; end if;
      next_state:='purging';
    else
      next_state:='active';
      if whole then
        update amux.apps set recycle_batch_id=null where id=a.id;
        perform amux.drain_environment_operations(a.id,b.id,true);
      end if;
    end if;
    update amux.app_recycle_batches set state=case when next_state='active' then 'restored' else next_state end where id=b.id;
    update amux.app_environments set lifecycle=next_state,recycle_batch_id=case when next_state='purging' then b.id end
      where app_id=a.id and recycle_batch_id=b.id;
  end if;
  return jsonb_build_object('lifecycle',next_state,'operationId',b.id,'revision',revision,
    'deletedAt',case when next_state<>'active' then b.deleted_at end,
    'purgeAfter',case when next_state<>'active' then b.purge_after end);
end $$;

-- The purge claim already fences live resources and in-flight work. For a
-- recorded null status, recheck unpublished evidence before using the worker's
-- existing not_deployed contract. Missing status and uncertain residue fail closed.
create or replace function amux.purge_manifest(b amux.app_recycle_batches) returns jsonb
language sql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
 select jsonb_build_object('appId',a.id,'batchId',b.id,'environmentId',b.environment_id,
   'oauth',case when b.environment_id is null then a.oauth_client_id end,
   'repository',case when b.environment_id is null then (select jsonb_build_object('remote',f.remote_url,
     'provider',b.repository_provider,'id',b.repository_id,
     'hosted',f.auth_kind is not distinct from 'gitea_deploy_key') from amux.app_forge_repos f where f.app_id=a.id) end,
   'targets',(select jsonb_agg(jsonb_build_object(
     'environmentId',e.id,'initial',e.id=m.initial_environment_id,'generation',e.generation::text,'code',e.code,
     'currentDeploymentId',e.current_deployment_id,'uninstallId',r.projection#>>'{undeploy_operation,id}',
     'status',case when r.projection->'fc_status'='null'::jsonb and b.prior->e.id::text='null'::jsonb
       and r.projection->>'fc_function_name' is null and r.projection->>'start_spec' is null
       and r.projection->>'deployed_revision' is null and r.projection->>'undeploy_operation' is null
       and not a.copy_deployment_pending
       and not exists(select from amux.app_environment_deployments d where d.environment_id=e.id and d.status='succeeded')
       and not exists(select from amux.app_environment_bindings x where x.environment_id=e.id and x.purpose in ('database','role','schema'))
       then 'not_deployed' else r.projection->>'fc_status' end,'app',jsonb_build_object(
       'id',a.id,'org_id',a.org_id,'slug',a.slug,'app_code',a.app_code,'infra_profile',a.infra_profile,
       'function_naming_mode',r.projection->>'function_naming_mode','fc_function_name',r.projection->>'fc_function_name',
       'fc_region',r.projection->>'fc_region','oss_bucket',a.oss_bucket),
     'bindings',coalesce((select jsonb_agg((to_jsonb(x)-'credential_ref')||jsonb_build_object('generation',x.generation::text)
       order by x.id) from amux.app_environment_bindings x where x.environment_id=e.id),'[]'::jsonb)
   ) order by e.id) from amux.app_environments e join amux.app_environment_runtime r on r.environment_id=e.id
     where e.app_id=a.id and e.recycle_batch_id=b.id))
 from amux.apps a join amux.app_environment_migrations m on m.app_id=a.id and m.phase='active' where a.id=b.app_id
$$;

-- A whole-app drain can coexist with an older environment batch. Only its
-- existing private finish transaction may clear the earlier target's branch.
create or replace function amux.guard_environment_writer() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare aid uuid:=new.app_id;
begin
  perform from amux.apps where id=aid and multi_environment_enabled_at is not null for no key update nowait;
  if not found then return new; end if;
  if tg_table_name='app_environment_registrations' then
    if exists(select from amux.app_environment_drains where app_id=aid) then
      raise exception 'environment_busy' using errcode='PT409';
    end if;
  elsif tg_table_name='app_lifecycle_operations' then
    if exists(select from amux.app_environment_operations where app_id=aid and finished_at is null)
      or exists(select from amux.app_environment_drains where app_id=aid)
      or new.kind='deploy' then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
  elsif old.lifecycle='purging' and new.lifecycle='purged'
    and (new.id,new.app_id)=(old.id,old.app_id)
    and new.name is null and new.branch is null and new.recycle_batch_id is null
    and amux.purge_finishing(aid,new.id) then
    return new;
  elsif exists(select from amux.app_environment_drains where app_id=aid)
    or exists(select from amux.app_environment_operations where environment_id=new.id and finished_at is null) then
    raise exception 'environment_busy' using errcode='PT409';
  end if;
  return new;
end $$;

  if owner_install then
    for idx in 1..cardinality(targets) loop
      if encode(sha256(convert_to(pg_get_functiondef(targets[idx]),'UTF8')),'hex')<>after_hashes[idx] then
        raise exception 'B1 recycle installation does not match for %',targets[idx]::regprocedure using errcode='55000';
      end if;
    end loop;
    perform set_config('search_path',prior_search_path,true);
  end if;
end
$install_recycle$;
