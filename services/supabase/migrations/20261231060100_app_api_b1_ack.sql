-- The guard enumerates expected rows. Fail closed if RLS could hide them.
do $preflight$
begin
  if current_user::regrole<>(select relowner from pg_class where oid='amux.app_api_deploy_scopes'::regclass)
    or not has_table_privilege(current_user,'amux.app_environment_operations','trigger')
    or exists(select from unnest(array['amux.apps','amux.app_environments','amux.app_environment_operations',
       'amux.app_api_scoped_withdrawals','amux.app_api_identity_retirements','amux.app_api_scoped_key_jobs']) t
       where not has_table_privilege(current_user,t,'select') or row_security_active(t::regclass))
  then raise exception 'b1_ack_owner_precheck' using errcode='42501'; end if;
end $preflight$;

-- Read one gateway only. An in-flight key job can lack an identity
-- retirement, but it still needs writer removal and a fresh observation.
create function amux.app_api_b1_withdrawal_ack(fence jsonb,gateway uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select count(*)>0 and bool_and((
   w.acknowledged_at is not null and w.observed_at is not null
   and w.gateway_generation is not null and w.snapshot_hash is not null
   and (r.reservation_id is not null and r.acknowledged_at is not null
     and (r.request_id,r.role,r.revision,r.version,r.generation,r.binding_revision,r.secret_id,r.key_id,r.thumbprint,
          r.app_id,r.app_environment_id,r.gateway_environment_id)
       is not distinct from
         (w.request_id,w.role,w.revision,w.version,w.generation,w.binding_revision,w.secret_id,w.key_id,w.thumbprint,
          w.app_id,w.app_environment_id,w.gateway_environment_id)
     or r.reservation_id is null and w.role='provider' and j.public_key_pem is null)
   and (w.role='caller' and w.secret_id is not null and w.job_id is null
     or w.role='provider' and w.job_id is not null and w.key_id is not null
       and (j.reservation_id,j.key_id,j.gateway_environment_id,j.team_id,j.app_id,j.app_environment_id)
         =(w.reservation_id,w.key_id,gateway,w.team_id,w.app_id,w.app_environment_id)
       and w.removed_at is not null and w.writer_resource_version is not null)
   and (w.team_id,w.app_id,w.app_environment_id,w.generation,w.binding_revision)
     =(a.team_id,o.app_id,o.environment_id,o.generation,o.binding_revision)
 ) is true)
 from amux.app_environment_operations o
 join amux.apps a on a.id=o.app_id
 join amux.app_environments e on (e.app_id,e.id,e.generation,e.binding_revision)
    =(o.app_id,o.environment_id,o.generation,o.binding_revision)
 join amux.app_api_scoped_withdrawals w on w.operation_id=o.id and w.gateway_environment_id=gateway
 left join amux.app_api_identity_retirements r on r.operation_id=o.id and r.reservation_id=w.reservation_id
 left join amux.app_api_scoped_key_jobs j on j.id=w.job_id
 where not exists (
   select from amux.app_api_identity_retirements required
   where required.operation_id=o.id and required.gateway_environment_id=gateway
     and not exists(select from amux.app_api_scoped_withdrawals x
       where x.operation_id=o.id and x.gateway_environment_id=gateway and x.reservation_id=required.reservation_id))
   -- Capture also includes unissued jobs, except those already withdrawn
   -- by an earlier operation. Require proof even when no identity exists.
   and not exists (
     select from amux.app_api_scoped_key_jobs pending
     where pending.app_environment_id=o.environment_id and pending.gateway_environment_id=gateway
       and pending.public_key_pem is null
       and not exists(select from amux.app_api_scoped_withdrawals x
         where x.job_id=pending.id and x.gateway_environment_id=gateway
           and (x.operation_id=o.id or (x.acknowledged_at is not null and x.removed_at is not null
             and x.acknowledged_at<o.started_at))))
   and o.kind='undeploy' and o.finished_at is null and o.attempt_id is null
   and o.id::text=fence->>'operationId'
   and fence=jsonb_build_object('teamId',a.team_id,'appId',a.id,'appEnvironmentId',e.id,
     'generation',o.generation::text,'bindingRevision',o.binding_revision::text,
     'operationId',o.id,'attemptId',null)
$$;
revoke all on function amux.app_api_b1_withdrawal_ack(jsonb,uuid) from public,anon,authenticated;
grant execute on function amux.app_api_b1_withdrawal_ack(jsonb,uuid) to service_role;

-- A direct claim must meet the same requirement as the adapter. Recompute
-- the expected gateways from frozen retirement and job facts as well as
-- the captured rows. A missing row must never shorten the required set.
create function amux.app_api_b1_require_ack() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare gateway uuid; fence jsonb;
begin
  -- Match app_api_capture_withdrawals. A staging-only 4B.2 uninstall
  -- has its own identity ACKs and never creates a scoped withdrawal.
  if not exists(select from amux.app_api_scoped_withdrawals where operation_id=old.id)
    and not exists(select from amux.app_api_scoped_placements where app_environment_id=old.environment_id)
    and not exists(select from amux.app_api_scoped_key_jobs where app_environment_id=old.environment_id)
    and not exists(select from amux.app_api_environment_edges where scoped_projection
      and old.environment_id in (caller_app_environment_id,target_app_environment_id))
  then return new; end if;
  for gateway in
    select gateway_environment_id from amux.app_api_scoped_withdrawals where operation_id=old.id
    union
    select gateway_environment_id from amux.app_api_identity_retirements where operation_id=old.id
    union
    select j.gateway_environment_id from amux.app_api_scoped_key_jobs j
      where j.app_environment_id=old.environment_id and j.public_key_pem is null
        and not exists(select from amux.app_api_scoped_withdrawals w where w.job_id=j.id
          and w.gateway_environment_id=j.gateway_environment_id and w.operation_id<>old.id
          and w.removed_at is not null and w.acknowledged_at<old.started_at)
  loop
    if fence is null then
      select jsonb_build_object('teamId',a.team_id,'appId',old.app_id,'appEnvironmentId',old.environment_id,
        'generation',old.generation::text,'bindingRevision',old.binding_revision::text,
        'operationId',old.id,'attemptId',null) into fence from amux.apps a where a.id=old.app_id;
    end if;
    if amux.app_api_b1_withdrawal_ack(fence,gateway) is not true then
      raise exception 'api_withdrawal_required' using errcode='55000';
    end if;
  end loop;
  return new;
end $$;
revoke all on function amux.app_api_b1_require_ack() from public,anon,authenticated,service_role;
create trigger b1_require_ack before update of snapshot,state,lease_until,finished_at on amux.app_environment_operations
  for each row when (old.kind='undeploy' and old.finished_at is null)
  execute function amux.app_api_b1_require_ack();
