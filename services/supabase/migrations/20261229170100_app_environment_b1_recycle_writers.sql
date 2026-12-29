-- Keep A1's app lock and legacy lifecycle checks. In sticky mode the
-- initial row may be a permanent tombstone. It owns no sibling writes.
create or replace function amux.serialize_environment_write() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare ids uuid[]; a record; target uuid;
begin
  if tg_table_name='app_delegations' then
    select array_agg(id) into ids from amux.apps where created_by_user_id in (old.principal_user_id,new.principal_user_id)
      or id in (select app_id from amux.app_grants where principal_user_id in (old.principal_user_id,new.principal_user_id));
  elsif tg_table_name='app_copy_jobs' then
    ids:=array[old.source_app_id,old.target_app_id,new.source_app_id,new.target_app_id];
  else
    ids:=array[old.app_id,new.app_id];
  end if;
  for a in select id,multi_environment_enabled_at,recycle_batch_id from amux.apps where id=any(ids) order by id for update nowait loop
    if tg_table_name='app_delegations' then continue; end if;
    if a.multi_environment_enabled_at is null then
      if (amux.lock_initial_environment(a.id)).id is null then continue; end if;
    else
      if tg_table_name='app_secrets' then
        target:=coalesce(new.app_environment_id,old.app_environment_id);
      elsif tg_table_name='app_cron_jobs' then
        target:=coalesce(new.environment_id,old.environment_id);
      end if;
      if target is not null then
        perform from amux.app_environments where id=target and app_id=a.id
          and (lifecycle='active' or (tg_op='DELETE' and lifecycle='purging')) for update nowait;
        if not found then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
      elsif a.recycle_batch_id is not null and tg_table_name in ('app_copy_jobs','app_secrets','app_forge_repos')
          and tg_op<>'DELETE' then
        raise exception 'lifecycle_conflict' using errcode='55000';
      end if;
    end if;
    if exists(select from amux.app_lifecycle_operations where app_id=a.id
      and status<>'succeeded' and (kind='delete' or (tg_table_name='app_copy_jobs' and kind='undeploy')))
      and not (tg_op='DELETE' and tg_table_name in ('app_secrets','app_forge_repos')) then
      raise exception 'lifecycle_conflict' using errcode='55000';
    end if;
  end loop;
  return coalesce(new,old);
end $$;

-- A1 finish_app_undeploy clears the endpoint but keeps env_deployed_at.
-- Normalize the runtime copy only when the exact successful A1 operation
-- proves that this is a historical clock. Never change the original app.
create function amux.normalize_uninstalled_initial() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if new.projection->>'fc_status'='uninstalled' and new.projection->>'env_deployed_at' is not null
      and new.projection->>'fc_endpoint' is null and new.projection#>>'{undeploy_operation,status}'='succeeded'
      and exists(select from amux.app_lifecycle_operations o
        join amux.app_environment_migrations m on m.app_id=o.app_id and m.initial_environment_id=o.environment_id
        join amux.app_environments e on e.id=o.environment_id and e.generation=o.generation
        where o.environment_id=new.environment_id and o.id::text=new.projection#>>'{undeploy_operation,id}'
          and o.kind='undeploy' and o.status='succeeded' and e.current_deployment_id is null) then
    new.projection:=new.projection||jsonb_build_object('historical_env_deployed_at',new.projection->'env_deployed_at',
      'env_deployed_at',null);
  end if;
  return new;
end $$;
revoke all on function amux.normalize_uninstalled_initial() from public,anon,authenticated,service_role;
create trigger normalize_uninstalled_initial before insert or update on amux.app_environment_runtime
  for each row execute function amux.normalize_uninstalled_initial();
update amux.app_environment_runtime set projection=projection
  where projection->>'fc_status'='uninstalled' and projection->>'env_deployed_at' is not null;

-- Keep the epoch after restore. A JIT issuer that observed the old epoch
-- before contacting Gitea must destroy its new key, even after a fast restore.
alter table amux.apps add column git_credential_epoch uuid;
alter table amux.app_recycle_batches add column git_freeze_pending boolean not null default false;
create function amux.track_recycle_git_freeze() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_table_name='apps' then
    new.git_credential_epoch:=new.recycle_batch_id;
  elsif tg_op='INSERT' then
    new.git_freeze_pending:=new.environment_id is null and exists(select from amux.app_forge_repos
      where app_id=new.app_id and auth_kind='gitea_deploy_key');
  elsif old.git_freeze_pending and new.state<>old.state then
    raise exception 'git_freeze_pending' using errcode='PT409';
  end if;
  return new;
end $$;
revoke all on function amux.track_recycle_git_freeze() from public,anon,authenticated,service_role;
-- A1's zz_environment_projection first verifies that only the batch pointer changed.
create trigger zzz_git_credential_epoch before update of recycle_batch_id on amux.apps
  for each row when (new.recycle_batch_id is not null and old.recycle_batch_id is distinct from new.recycle_batch_id)
  execute function amux.track_recycle_git_freeze();
create trigger git_freeze_barrier before insert or update of state on amux.app_recycle_batches
  for each row execute function amux.track_recycle_git_freeze();
update amux.app_recycle_batches b set git_freeze_pending=true
  where b.environment_id is null and b.state='recycled'
    and exists(select from amux.app_forge_repos where app_id=b.app_id and auth_kind='gitea_deploy_key');

create function amux.confirm_recycle_git_freeze(p_app uuid,p_batch uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform from amux.apps where id=p_app and recycle_batch_id=p_batch for update;
  if not found then return false; end if;
  update amux.app_recycle_batches set git_freeze_pending=false
    where id=p_batch and app_id=p_app and environment_id is null and state='recycled' and git_freeze_pending;
  return exists(select from amux.app_recycle_batches where id=p_batch and app_id=p_app
    and environment_id is null and state in ('recycled','purging') and not git_freeze_pending);
end $$;
revoke all on function amux.confirm_recycle_git_freeze(uuid,uuid) from public,anon,authenticated;
grant execute on function amux.confirm_recycle_git_freeze(uuid,uuid) to service_role;
