-- A1 emergency stop. Only the stop bit may change, never the evidence used
-- to identify a specific cutover. No client, including service_role, has
-- direct table privileges. There is deliberately no thaw or fallback RPC.
alter table amux.app_environment_cutovers add column frozen boolean not null default false;

create or replace function amux.app_environment_cutover(p_app_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
  select jsonb_build_object('appId',app_id,'initialId',initial_id,'deployment',deployment,'runId',run_id,
    'phase',phase,'generation',generation,'sourceRevision',source_revision,'targetRevision',target_revision,
    'apiRevision',api_revision,'resultRevision',result_revision,'changedAt',changed_at,'frozen',frozen)
  from amux.app_environment_cutovers where app_id=$1 order by generation desc limit 1
$$;

create function amux.freeze_environment_writes(p_app_id uuid,p_deployment text,p_run_id text,
  p_initial_id uuid,p_generation bigint) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare receipt amux.app_environment_cutovers;
begin
  -- Same ordering as switch_app_environment. In-flight work may have already
  -- advanced environment.generation or changed the source: match the routing
  -- epoch and original receipt, not the very evidence now under investigation.
  perform from amux.apps where id=p_app_id for update;
  perform from amux.app_environment_migrations where app_id=p_app_id and phase='active'
    and initial_environment_id=p_initial_id and cutover_generation=p_generation for update;
  if not found then raise exception 'cutover_mismatch' using errcode='55000'; end if;
  select * into receipt from amux.app_environment_cutovers
    where app_id=p_app_id order by generation desc limit 1 for update;
  if not found or row(receipt.deployment,receipt.run_id,receipt.phase,receipt.initial_id,receipt.generation)
    is distinct from row(p_deployment,p_run_id,'active'::text,p_initial_id,p_generation) then
    raise exception 'cutover_mismatch' using errcode='55000';
  end if;
  if not receipt.frozen then
    update amux.app_environment_cutovers set frozen=true where app_id=p_app_id and generation=p_generation;
  end if;
end $$;
revoke all on function amux.freeze_environment_writes(uuid,text,text,uuid,bigint) from public,anon,authenticated;
grant execute on function amux.freeze_environment_writes(uuid,text,text,uuid,bigint) to service_role;

-- A deleted grantor's FK clears attribution, not access. Rebuilding every
-- grant of this member (the ordinary P2 projection) would delete and insert
-- permissions on unrelated, possibly frozen, apps. Update just this mirror.
create function amux.removed_environment_grantor(previous amux.app_member_access,current_row amux.app_member_access)
returns boolean language sql volatile set search_path=pg_catalog as $$
  select previous.granted_by_member_id is not null
    and current_row.granted_by_member_id is null
    and to_jsonb(previous)-'granted_by_member_id'=to_jsonb(current_row)-'granted_by_member_id'
    and not exists(select from amux.actors where id=previous.granted_by_member_id)
$$;
revoke all on function amux.removed_environment_grantor(amux.app_member_access,amux.app_member_access)
  from public,anon,authenticated,service_role;

-- Scope access edits to the affected app. The separate actors.user_id
-- trigger still refreshes every grant when the identity itself changes.
create function amux.project_environment_member(aid uuid,mid uuid) returns void
language plpgsql set search_path=pg_catalog as $$
begin
  delete from amux.app_grants where app_id=aid and legacy_member_id=mid and source='legacy';
  insert into amux.app_grants(app_id,principal_user_id,level,granted_by_user_id,source,
                              legacy_member_id,created_at,updated_at)
    select m.app_id,ac.user_id,amux.app_grant_level(m.permission_level),gb.user_id,'legacy',
           m.member_id,m.created_at,m.updated_at
    from amux.app_member_access m join amux.actors ac on ac.id=m.member_id
    left join amux.actors gb on gb.id=m.granted_by_member_id
    where m.app_id=aid and m.member_id=mid and ac.user_id is not null
    on conflict do nothing;
end $$;
revoke all on function amux.project_environment_member(uuid,uuid) from public,anon,authenticated,service_role;

create or replace function amux.trg_app_member_access_project() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  -- BEFORE already cleared only the matching projected grantor. AFTER
  -- triggers can be queued until the nested FK action has returned.
  if tg_op='UPDATE' and amux.removed_environment_grantor(old,new) then return null; end if;
  if tg_op='UPDATE' and row(new.app_id,new.member_id) is distinct from row(old.app_id,old.member_id) then
    perform amux.project_environment_member(old.app_id,old.member_id);
  end if;
  perform amux.project_environment_member(new.app_id,new.member_id);
  return null;
end $$;

-- Lock the receipt even when still writable. A freeze must drain earlier
-- management writes. Never wait here while holding a child lock that an
-- admission or freeze transaction could need. Inspect OLD as well as NEW
-- so updates cannot move a protected resource out of the frozen scope.
create function amux.guard_frozen_environment() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare ids uuid[]; stopped boolean;
begin
  case tg_table_name
    -- Only nested FK cleanup after a parent actually disappeared. Direct
    -- grant edits and changes to any other field still take the freeze lock.
    when 'app_member_access' then
      if tg_op='DELETE' and pg_trigger_depth()>1 and not exists(select from amux.actors where id=old.member_id)
        then return old; end if;
      if tg_op='UPDATE' and pg_trigger_depth()>1 and amux.removed_environment_grantor(old,new) then
        -- While OLD is visible the nested guard can independently verify
        -- the deleted actor, even if its auth.users account still exists.
        update amux.app_grants set granted_by_user_id=null
          where app_id=old.app_id and legacy_member_id=old.member_id and source='legacy'
            and granted_by_user_id is not null;
        return new;
      end if;
      ids:=array[old.app_id,new.app_id];
    when 'app_grants' then
      if tg_op='DELETE' and pg_trigger_depth()>1 and (
          (old.principal_user_id is not null and not exists(select from auth.users where id=old.principal_user_id))
          or (old.principal_org_id is not null and not exists(select from public.orgs where id=old.principal_org_id))
          or (old.legacy_member_id is not null and not exists(select from amux.actors where id=old.legacy_member_id))
          -- Unlinking an existing identity revokes only its legacy mirrors.
          -- A transfer to another user would grant access and remains fenced.
          or (old.source='legacy' and exists(select from amux.actors
              where id=old.legacy_member_id and user_id is null)))
        then return old; end if;
      if tg_op='UPDATE' and pg_trigger_depth()>1 and old.granted_by_user_id is not null
        and new.granted_by_user_id is null and to_jsonb(old)-'granted_by_user_id'=to_jsonb(new)-'granted_by_user_id'
        and (not exists(select from auth.users where id=old.granted_by_user_id)
          or (pg_trigger_depth()>2 and old.source='legacy' and exists(
            select from amux.app_member_access m where m.app_id=old.app_id and m.member_id=old.legacy_member_id
              and m.granted_by_member_id is not null
              and not exists(select from amux.actors where id=m.granted_by_member_id))))
        then return new; end if;
      ids:=array[old.app_id,new.app_id];
    when 'app_env_vars' then
      if tg_op='UPDATE' and pg_trigger_depth()>1 and (
          (old.updated_by_member_id is not null and new.updated_by_member_id is null
            and to_jsonb(old)-'updated_by_member_id'=to_jsonb(new)-'updated_by_member_id'
            and not exists(select from amux.members where id=old.updated_by_member_id))
          or (old.updated_by_user_id is not null and new.updated_by_user_id is null
            and to_jsonb(old)-'updated_by_user_id'=to_jsonb(new)-'updated_by_user_id'
            and not exists(select from auth.users where id=old.updated_by_user_id)))
        then return new; end if;
      ids:=array[old.app_id,new.app_id];
    when 'apps' then ids:=array[old.id,new.id];
    when 'app_environment_bindings','app_environment_deployments' then
      ids:=array(select app_id from amux.app_environments where id in (old.environment_id,new.environment_id));
    when 'app_copy_jobs' then
      ids:=array[old.source_app_id,new.source_app_id,old.target_app_id,new.target_app_id];
    when 'app_copy_snapshots' then
      ids:=array(select unnest(array[source_app_id,target_app_id]) from amux.app_copy_jobs where id in (old.job_id,new.job_id));
    when 'app_api_requests' then
      ids:=array[old.target_app_id,new.target_app_id,old.caller_app_id,new.caller_app_id];
    when 'app_api_request_items' then
      ids:=array(select unnest(array[target_app_id,caller_app_id]) from amux.app_api_requests
        where id in (old.request_id,new.request_id));
    when 'app_api_confirmations' then
      ids:=array[old.app_id,new.app_id,(old.preview->>'targetAppId')::uuid,(new.preview->>'targetAppId')::uuid,
        (old.preview->>'callerAppId')::uuid,(new.preview->>'callerAppId')::uuid];
    when 'app_api_stage_one_routes' then
      ids:=array[old.target_app_id,new.target_app_id]||array(select caller_app_id
        from amux.app_api_stage_one_route_callers where route_id in (old.id,new.id));
    when 'app_api_stage_one_route_callers' then
      ids:=array[old.caller_app_id,new.caller_app_id]||array(select target_app_id
        from amux.app_api_stage_one_routes where id in (old.route_id,new.route_id));
    when 'app_api_operation_routes' then
      ids:=array(select app_id from amux.app_api_operations where id in (old.operation_id,new.operation_id)
        union select caller_app_id from amux.app_api_stage_one_route_callers where route_id in (old.route_id,new.route_id));
    when 'app_api_direct_routes' then ids:=array[old.target_app_id,new.target_app_id];
    when 'app_cron_jobs' then
      if tg_op='UPDATE' and pg_trigger_depth()>1 and (
          (old.created_by_member_id is not null and new.created_by_member_id is null
            and to_jsonb(old)-'created_by_member_id'=to_jsonb(new)-'created_by_member_id'
            and not exists(select from amux.members where id=old.created_by_member_id))
          or (old.created_by_user_id is not null and new.created_by_user_id is null
            and to_jsonb(old)-'created_by_user_id'=to_jsonb(new)-'created_by_user_id'
            and not exists(select from auth.users where id=old.created_by_user_id)))
        then return new; end if;
      -- Existing executions still claim the single cursor. Editing a schedule,
      -- owner, payload or enabled flag remains a management write.
      if tg_op='UPDATE' and to_jsonb(old)-array['last_run_at','next_run_at','updated_at']
          = to_jsonb(new)-array['last_run_at','next_run_at','updated_at'] then return new; end if;
      ids:=array[old.app_id,new.app_id];
    else ids:=array[old.app_id,new.app_id];
  end case;
  -- A transaction with an older fixed snapshot could otherwise miss the
  -- receipt entirely. Lock the rows changed by shadow and activation; a
  -- concurrent version then forces a serialization failure.
  if current_setting('transaction_isolation') in ('repeatable read','serializable') then
    perform from amux.apps where id=any(ids) order by id for share nowait;
    perform from amux.app_environment_migrations where app_id=any(ids) order by app_id for share nowait;
  end if;
  for stopped in select frozen from amux.app_environment_cutovers
      where app_id=any(ids) order by app_id,generation for share nowait loop
    if stopped then raise exception 'environment_writes_frozen' using errcode='55000'; end if;
  end loop;
  return coalesce(new,old);
end $$;
revoke all on function amux.guard_frozen_environment() from public,anon,authenticated,service_role;

-- Keep entry/session reads, user data, Cron run logs and shared org identity
-- (including revocations) independent of per-app management availability.
do $$
declare tbl text;
begin
  foreach tbl in array array['apps','app_environment_migrations','app_environments',
      'app_environment_deployments','app_environment_bindings','app_lifecycle_operations',
      'app_env_vars','app_secrets','app_forge_repos','app_cron_jobs','app_copy_jobs','app_copy_snapshots',
      'app_grants','app_member_access','app_links','app_api_callers','app_api_signing_keys',
      'app_api_enrollments','app_api_key_jobs','app_api_jobs','app_api_stage_one_deploy_receipts',
      'app_api_stage_one_routes','app_api_stage_one_route_callers','app_api_direct_routes',
      'app_api_operations','app_api_documents','app_api_operation_versions','app_api_operation_routes',
      'app_api_document_publications','app_api_requests','app_api_request_items','app_api_confirmations']
  loop
    execute format('create trigger a1_guard_frozen before insert or update or delete on amux.%I
                    for each row execute function amux.guard_frozen_environment()',tbl);
  end loop;
end $$;

-- A worker may have obtained its lease before the incident. Its last fence
-- check before calling the provider is also a write admission, even though
-- the check itself only locks rows. Preserve all prior token/lease checks.
alter function amux.assert_environment_fence(uuid,uuid,uuid,bigint) rename to check_environment_operation_lease;
revoke all on function amux.check_environment_operation_lease(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,service_role;
create function amux.assert_environment_fence(p_app uuid,p_environment uuid,p_op uuid,p_generation bigint)
returns void language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform amux.check_environment_operation_lease(p_app,p_environment,p_op,p_generation);
  if (select frozen from amux.app_environment_cutovers
      where app_id=p_app order by generation desc limit 1 for share nowait) then
    raise exception 'environment_writes_frozen' using errcode='55000';
  end if;
end $$;
revoke all on function amux.assert_environment_fence(uuid,uuid,uuid,bigint) from public,anon,authenticated;
grant execute on function amux.assert_environment_fence(uuid,uuid,uuid,bigint) to service_role;
