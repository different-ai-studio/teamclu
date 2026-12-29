-- A release admission persists its source pin on begin. Existing unpinned
-- operations may drain under B1. Never attach synthetic releases to them.
create function amux.require_environment_release() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if not exists (
    select from amux.app_environments e
      join amux.app_environment_deployments d on d.environment_id=e.id and d.id=e.latest_attempt_id
      join amux.app_releases r on r.id=d.release_id and r.app_id=e.app_id
    where e.id=new.environment_id and e.app_id=new.app_id and d.id=new.attempt_id
      and e.generation=new.generation and d.generation=new.generation
      and d.actor_id=new.actor_id and e.binding_revision=new.binding_revision
      and r.manifest->'source'=old.snapshot->'sourcePin'
      and r.manifest#>>'{artifact,digest}'=d.artifact_digest and d.git_sha=new.source_sha
      and d.config_ref is not distinct from (old.snapshot->>'configRevision')
      and ((new.state='deploying' and d.status='running' and d.config_ref is not distinct from e.desired_config_ref)
        or (new.state='succeeded' and d.status='succeeded' and e.current_deployment_id=d.id))
  ) then raise exception 'release_required' using errcode='PT409'; end if;
  return new;
end $$;
create trigger require_environment_release before update of state on amux.app_environment_operations
  for each row when (old.kind='deploy' and old.snapshot ? 'sourcePin' and new.state in ('deploying','succeeded'))
  execute function amux.require_environment_release();
revoke all on function amux.require_environment_release() from public,anon,authenticated,service_role;

-- Read the attempt and its serving evidence under the same authorization
-- and locks as environment_service. Never return tokens or private inputs.
create function amux.environment_release_status(p_user uuid,p_app uuid,p_environment uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; o amux.app_environment_operations; result jsonb; receipt jsonb;
begin
  perform amux.environment_service(p_user,p_app,p_environment,'read',null);
  select * into strict e from amux.app_environments where id=p_environment and app_id=p_app;
  select * into o from amux.app_environment_operations where environment_id=e.id
    and generation=e.generation and attempt_id=e.latest_attempt_id and kind='deploy';
  -- B1 begin owns reclamation. A read may report eligibility but never
  -- clears the fence, particularly after a provider write was claimed.
  if o.finished_at is null and o.state in ('reserved','uploading','awaiting_build','building')
     and o.lease_until<=clock_timestamp() then
    return jsonb_build_object('attemptId',e.latest_attempt_id,'state','expired','startedAt',null);
  end if;
  result:=jsonb_build_object('attemptId',e.latest_attempt_id,'state',o.state,
    'startedAt',case when o.finished_at is null then o.started_at end);
  if o.state='succeeded' and o.binding_revision=e.binding_revision and o.attempt_id=e.current_deployment_id then
    select jsonb_build_object('status','live','appEnvironmentId',e.id,'attemptId',d.id,
      'releaseId',r.id,'artifactDigest',d.artifact_digest) into receipt
      from amux.app_environment_deployments d join amux.app_releases r on r.id=d.release_id
      where d.id=o.attempt_id and d.environment_id=e.id and d.generation=e.generation
        and d.status='succeeded' and d.verified_at is not null and r.app_id=p_app
        and r.manifest->'source'=o.snapshot->'sourcePin' and r.manifest#>>'{artifact,digest}'=d.artifact_digest;
    if receipt is not null then result:=result||jsonb_build_object('deploymentReceipt',receipt); end if;
  end if;
  return result;
end $$;
revoke all on function amux.environment_release_status(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function amux.environment_release_status(uuid,uuid,uuid) to service_role;
