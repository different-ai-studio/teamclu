-- Record a pre-provider failure on the claimed row without clearing its
-- deployment endpoint or completed steps. Explicit retry reuses this job.
create function amux.fail_environment_undeploy_check(p_operation_id uuid,p_owner uuid,p_generation bigint)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_lifecycle_operations;
begin
  select * into o from amux.app_lifecycle_operations where id=p_operation_id and kind='undeploy';
  if not found or o.environment_id is null then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  perform amux.assert_environment_fence(o.app_id,o.environment_id,p_operation_id,p_generation);
  update amux.app_lifecycle_operations set status='failed',lease_until=null,updated_at=clock_timestamp(),
      error='Deployment binding or snapshot verification failed. Check resource ownership before retry.'
    where id=p_operation_id and status='running' and not in_flight
      and lease_owner=p_owner and lease_until>clock_timestamp() and generation=p_generation;
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  update amux.apps set fc_status='uninstall_failed',updated_at=clock_timestamp() where id=o.app_id;
end $$;

-- The original digest includes all historical keys and versions. Store the
-- exact verified per-key hashes once, before the first destructive batch.
create function amux.pin_environment_archive_cleanup(p_app uuid,p_environment uuid,p_generation bigint,
  p_bucket text,p_digest text,p_objects jsonb)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; o amux.app_lifecycle_operations;
begin
  e:=amux.lock_initial_environment(p_app);
  select * into o from amux.app_lifecycle_operations where app_id=p_app and environment_id=e.id
    and generation=p_generation and status='running' and in_flight
    and (kind='delete' or (kind='undeploy' and lease_until>clock_timestamp())) for update;
  if not found or e.id is distinct from p_environment or e.generation is distinct from p_generation then
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  perform amux.assert_environment_fence(p_app,p_environment,o.id,p_generation);
  if not coalesce(p_digest ~ '^[0-9a-f]{64}$' and jsonb_typeof(p_objects)='object' and p_objects<>'{}',false)
    or exists(select from jsonb_each(p_objects) where key !~ '^[0-9a-f]{64}$'
      or jsonb_typeof(value)<>'string' or value#>>'{}' !~ '^[0-9a-f]{64}$') then
    raise exception 'archive_cleanup_conflict' using errcode='55000';
  end if;
  update amux.app_environment_bindings
    set evidence=jsonb_set(evidence,'{cleanupVersions}',p_objects)
    where environment_id=e.id and purpose='artifact' and is_exclusive and manager='legacy'
      and external_id=p_bucket and resource_locator='oss:'||p_bucket and subpath='apps/'||p_app||'/'
      and evidence->>'version'=p_digest
      and (not (evidence ? 'cleanupVersions') or evidence->'cleanupVersions'=p_objects);
  if not found then raise exception 'archive_cleanup_conflict' using errcode='55000'; end if;
end $$;
revoke all on function amux.fail_environment_undeploy_check(uuid,uuid,bigint),
  amux.pin_environment_archive_cleanup(uuid,uuid,bigint,text,text,jsonb) from public,anon,authenticated;
grant execute on function amux.fail_environment_undeploy_check(uuid,uuid,bigint),
  amux.pin_environment_archive_cleanup(uuid,uuid,bigint,text,text,jsonb) to service_role;
