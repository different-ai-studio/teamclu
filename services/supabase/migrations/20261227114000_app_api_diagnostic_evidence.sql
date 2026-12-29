-- Read only. Use the same caller scope and direct publication proof as the
-- operation view and default access list. Never return another caller's data.
create or replace function amux.app_api_diagnose(p_caller_user_id uuid,p_app_id uuid,p_operation_id uuid,p_environment_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
declare
 own jsonb; o amux.app_api_operations; e amux.app_api_environments;
 r amux.app_api_stage_one_routes; source jsonb; roles text[]; waiting text;
 desired boolean; effective boolean; applied bigint; prep text;
 publication text:='unknown'; ack_at timestamptz; guard text;
begin
 own:=amux.app_api_operation_core($1,'own',$2,jsonb_build_object('gatewayEnvironmentId',$4,'operationId',$3),'{}');
 desired:=(own->>'granted')::boolean;
 select * into o from amux.app_api_operations where id=$3;
 select * into e from amux.app_api_environments where id=$4;
 select * into r from amux.app_api_stage_one_routes
  where id=(amux.app_api_operation_view($3,$4)->>'routeId')::uuid and o.retired_at is null;
 if r.id is null then
  desired:=false;
 else
  select g.acknowledged_at into ack_at from amux.app_api_gateway_releases g join amux.app_api_jobs j
     on j.environment_id=g.environment_id and j.generation=g.generation and j.id=g.job_id
      and j.state='succeeded' and j.publisher_snapshot_hash=g.snapshot_hash and j.stage_one_publisher_owned
      and j.publisher_ack_lease_fingerprint is not null
     where g.environment_id=e.id and g.generation=e.applied_generation and g.publisher_instance='cloud-api-direct-v1'
      and g.direct_routes_hash is not null and e.stage_one_publisher_managed
      and e.direct_write_hash is null and e.applied_generation>=r.desired_generation;
  if found then
   if not exists(select from amux.app_api_direct_routes d where d.environment_id=e.id
      and d.target_app_id=o.app_id and d.method=o.method and d.path=o.path) then
    effective:=false;
   else
    source:=amux.app_api_stage_one_publisher_source(e.id,e.generation);
    select (t->'callerAppIds') ? $2::text into effective from jsonb_array_elements(source->'routes') t
     join amux.app_api_direct_routes d on d.target_app_id=o.app_id and d.method=o.method and d.path=o.path
      and d.environment_id=e.id and d.generation=e.applied_generation
      and d.target_hash=amux.app_api_target_hash(source,o.app_id)
      and d.callers_hash=sha256(convert_to((t->'callerAppIds')::text,'UTF8'))
     where t->>'targetAppId'=o.app_id::text and t->>'method'=o.method and t->>'path'=o.path
      and t->>'teamId'=r.team_id::text and t ? 'attemptId';
   end if;
   if effective is not null then applied:=e.applied_generation; end if;
  end if;
  select array_agg(state),case count(*) filter(where state='waiting_deploy')
   when 2 then 'both' when 1 then min(role::text) filter(where state='waiting_deploy') end into roles,waiting from amux.app_api_enrollments where environment_id=e.id and team_id=r.team_id
   and ((role='provider' and app_id=o.app_id) or (role='caller' and app_id=$2));
  -- Probe evidence belongs to the provider's committed deployment. It does
  -- not depend on the caller's readiness and never proves a business call.
  select p.guard_status into guard
   from amux.app_api_enrollments p
   join amux.apps a on a.id=p.app_id and a.team_id=p.team_id
   join amux.app_api_signing_keys k on k.environment_id=p.environment_id and k.app_id=p.app_id
    and k.team_id=p.team_id and k.revision=p.revision and k.deployed_attempt_id=p.attempt_id
   join amux.app_api_stage_one_deploy_receipts d on d.attempt_id=p.attempt_id and d.app_id=a.id
    and d.team_id=p.team_id and d.environment_id=p.environment_id and d.function_name=a.fc_function_name
    and d.app_revision=a.deployed_revision and d.build_revision=a.deployed_revision
    and d.signing_key_id=k.key_id and d.signing_key_revision=k.revision and d.public_key_thumbprint=p.thumbprint
   where p.environment_id=e.id and p.app_id=o.app_id and p.team_id=r.team_id and p.role='provider'
    and a.fc_status='live' and a.deploy_token is null and a.undeploy_operation is null
    and (p.guard_status<>'probe_passed' or (p.state='ready' and k.deployed_revision=k.revision
      and k.deployed_app_revision=a.deployed_revision));

  -- The current gateway job publishes the whole snapshot. A matching ACK
  -- survives unrelated jobs. An outstanding Admin mutation blocks all proof.
  if effective=desired then
   publication:='confirmed';
  elsif e.direct_write_hash is null then
   select case
     when j.stage_one_publisher_owned and j.publisher_failure_count>0
      and ((j.state='failed' and j.publisher_retry_at is not null) or j.state='running') then 'retrying'
     when j.state='failed' and j.stage_one_publisher_owned then 'failed'
     when j.state in ('queued','running') or (desired and effective=false) then 'pending'
     else 'unknown' end into publication
    from amux.app_api_jobs j where j.environment_id=e.id and j.generation=e.generation
     and j.generation>=r.desired_generation;
   publication:=coalesce(publication,'unknown');
  end if;
  prep:=case when effective then 'ready'
   when not desired and effective=false then 'disabled'
   when not desired then 'publishing'
   when 'suspended'=any(roles) then 'suspended'
   when 'failed'=any(roles) or publication='failed' then 'failed'
   when roles && array['provisioning_key','waiting_projection'] then 'waiting_key'
   when 'waiting_deploy'=any(roles) then 'waiting_deploy'
   when 'verifying'=any(roles) then 'verifying'
   else 'publishing' end;
 end if;
 return jsonb_build_object('operationId',o.id,'method',o.method,'path',o.path,'desired',desired,
  'effective',effective,'desiredGeneration',r.desired_generation,'appliedGeneration',applied,'preparationState',prep,
  'publicationState',publication,'observedAt',case when publication='confirmed' then ack_at end,'guardStatus',guard,
  'waitingDeployment',case when prep='waiting_deploy' then waiting end);
end $$;
revoke all on function amux.app_api_diagnose(uuid,uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function amux.app_api_diagnose(uuid,uuid,uuid,uuid) to service_role;
