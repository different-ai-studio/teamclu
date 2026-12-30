-- Same owner as M2. Reservation alone is not a dispatch acknowledgement.
-- Only the SDK caller may acknowledge an accepted or ambiguous Alias update.
alter table amux.app_environment_fc_switches add column alias_dispatched_at timestamptz;

create function amux.fc_reconcile(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb,p_step text,p_hash text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  o amux.app_environment_operations:=amux.fc_lock(p_user,p_app,p_environment,p_fence);
  s amux.app_environment_fc_switches; publisher uuid;
begin
  select * into s from amux.app_environment_fc_switches where operation_id=o.id and app_id=p_app and environment_id=p_environment
    and actor_id=o.actor_id and generation=o.generation and request_hash=p_hash;
  if not found or p_step is null or p_step not in ('read','dispatched') then
    raise exception 'fc_reconcile_conflict' using errcode='PT409';
  end if;
  if o.finished_at is not null then
    if p_step='read' and s.phase=o.state and s.phase in ('succeeded','failed') then
      return jsonb_build_object('operationId',o.id,'generation',o.generation::text,'phase',s.phase);
    end if;
    raise exception 'stale_environment_operation' using errcode='55000';
  end if;
  perform amux.fc_check_switch(s);
  if p_step='dispatched' then
    update amux.app_environment_fc_switches set alias_dispatched_at=clock_timestamp()
      where operation_id=o.id and phase='alias' and from_version is not null and alias_dispatched_at is null
      returning * into s;
    if not found then raise exception 'fc_reconcile_conflict' using errcode='PT409'; end if;
  end if;
  if s.phase in ('alias','verified') then
    if o.kind='deploy' and not exists (
      select from amux.app_environment_deployments d join amux.app_releases r on r.id=d.release_id
        where d.id=o.attempt_id and d.id=s.target_deployment_id and d.environment_id=s.environment_id
          and d.status='running' and d.generation=s.generation and d.config_ref is not distinct from s.config_ref
          and r.app_id=p_app and r.manifest->'source'=o.snapshot->'sourcePin'
          and r.manifest#>>'{artifact,digest}'=s.evidence->>'artifactDigest'
          and r.manifest#>>'{artifact,crc64}'=s.entry->>'checksum' and s.request_hash=o.request_hash
    ) then raise exception 'fc_reconcile_conflict' using errcode='PT409'; end if;
    -- The current operation owns the alias. Rollback still needs the original
    -- publish operation's marker on the retained version.
    select v.operation_id into strict publisher from amux.app_environment_fc_versions v
      where v.environment_id=s.environment_id and v.app_id=s.app_id and v.deployment_id=s.target_deployment_id
        and v.version_id=s.to_version and v.function_id=s.target->>'functionId'
        and v.function_name=s.target->>'functionName' and v.account_id=s.target->>'accountId' and v.region=s.target->>'region'
        and ((o.kind='rollback' and v.status='retained' and v.source='deploy') or
          (o.kind in ('adopt','deploy') and v.status='candidate' and v.operation_id=o.id and v.source=o.kind));
  end if;
  return jsonb_build_object('operationId',o.id,'generation',o.generation::text,'kind',o.kind,'phase',s.phase,
    'from',s.from_version,'to',s.to_version,'entry',s.entry,'evidence',s.evidence,'targetDeploymentId',s.target_deployment_id,
    'versionOperationId',publisher,'dispatched',s.alias_dispatched_at is not null);
end $$;
revoke all on function amux.fc_reconcile(uuid,uuid,uuid,jsonb,text,text) from public,anon,authenticated;
grant execute on function amux.fc_reconcile(uuid,uuid,uuid,jsonb,text,text) to service_role;
