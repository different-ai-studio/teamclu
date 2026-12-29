-- Install under the C1 owner. B1 writers already serialize on the environment.
-- Guard the row itself so put/delete, variable copy and future projection writers
-- all roll back their entire statement. Before claim the normal config check applies.
create function amux.guard_fc_config() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_environment_operations where environment_id=old.id and finished_at is null
       and (kind in ('adopt','rollback') or (kind='deploy' and state='deploying' and snapshot ? 'fcRelease')))
    then raise exception 'fc_config_locked' using errcode='PT409'; end if;
  return new;
end $$;
revoke all on function amux.guard_fc_config() from public,anon,authenticated,service_role;
create trigger guard_fc_config after update on amux.app_environments
  for each row when (old.desired_config_ref is distinct from new.desired_config_ref)
  execute function amux.guard_fc_config();

-- Legacy 'rejected' checkpoints include undifferentiated 4xx responses.
-- Only the stricter SDK classification ('refused') can support failure.
alter table amux.app_environment_fc_switches
  add column alias_refused boolean not null default false,
  drop constraint fc_rejected_stays_pending,
  add constraint fc_refusal_proof check(not alias_refused or alias_rejected),
  add constraint fc_rejected_terminal check(not alias_rejected or
    (alias_marker_digest is not null and alias_dispatched_at is null and
     (phase='alias' or (phase='failed' and alias_refused))));

create or replace function amux.fc_alias_dispatch(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb,
  p_step text,p_hash text,p_digest text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  data jsonb;
  s amux.app_environment_fc_switches;
begin
  -- Take M2's environment/operation locks and recheck the request, live
  -- authority, publisher, deployment and bindings before any checkpoint.
  data:=amux.fc_reconcile(p_user,p_app,p_environment,p_fence,
    case when p_step='dispatched' then 'dispatched' else 'read' end,p_hash);
  select * into strict s from amux.app_environment_fc_switches where operation_id=(data->>'operationId')::uuid;
  if p_step in ('prepare','rejected','refused') then
    if s.phase<>'alias' or s.from_version is null or s.alias_dispatched_at is not null or s.alias_rejected
      or p_digest is null or p_digest !~ '^[a-f0-9]{64}$'
      or (p_step='prepare' and s.alias_marker_digest is not null)
      or (p_step in ('rejected','refused') and s.alias_marker_digest is distinct from p_digest)
      then raise exception 'fc_dispatch_conflict' using errcode='PT409'; end if;
    update amux.app_environment_fc_switches set alias_marker_digest=p_digest,alias_refused=(p_step='refused'),
      alias_rejected=(p_step in ('rejected','refused'))
      where operation_id=s.operation_id returning * into s;
  elsif p_step is null or p_step not in ('read','dispatched') or p_digest is not null then
    raise exception 'fc_dispatch_conflict' using errcode='PT409';
  end if;
  return data||jsonb_build_object('markerDigest',s.alias_marker_digest,'rejected',s.alias_rejected);
end $$;

-- B1 remains the sole owner. The immutable selection, reason and request
-- identity are recorded in the same transaction as its generation increment.
create or replace function amux.fc_rollback(p_user uuid,p_app uuid,p_environment uuid,p_deployment uuid,
  p_action text,p_request jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; o amux.app_environment_operations; a amux.apps;
  actor uuid; k text:='rollback:'||(p_request->>'requestId'); f jsonb;
  selected jsonb; live jsonb; reason text; replay boolean:=false;
  sw amux.app_environment_fc_switches;
  proof jsonb:=case when p_action='not_written' then p_request end;
  selection jsonb;
begin
  if proof is not null then p_request:=proof-array['markerDigest','fence']; end if;
  selection:=p_request||jsonb_build_object('deploymentId',p_deployment);
  perform amux.environment_operation(p_user,p_app,p_environment,'read','{}');
  select * into strict e from amux.app_environments where id=p_environment and app_id=p_app for no key update;
  if p_action is null or p_action not in ('read','begin','cancel','not_written')
    or (p_request is null and p_action<>'read') or (p_request is not null and
      (p_request-array['requestId','requestHash','expectedGeneration','expectedServingId','previewDigest','reason']='{}'
       and (p_request->>'requestId')::uuid is not null and p_request->>'requestHash' ~ '^[0-9a-f]{64}$'
       and p_request->>'previewDigest' ~ '^[0-9a-f]{64}$' and length(btrim(p_request->>'reason')) between 1 and 500
       and p_request->>'expectedGeneration' ~ '^[0-9]{1,19}$' and (p_request->>'expectedServingId')::uuid is not null) is not true)
    then raise exception 'invalid_rollback' using errcode='PT400'; end if;
  if not exists(select from amux.app_environment_deployments where environment_id=e.id and id=p_deployment)
    then raise exception 'unknown_deployment' using errcode='PT404'; end if;
  a:=amux.runtime_app(p_app,p_environment);
  select id into strict actor from amux.actors where team_id=a.team_id and user_id=p_user;
  select * into o from amux.app_environment_operations where environment_id=e.id and request_key=k for update;
  if found then
    if o.kind<>'rollback' or o.actor_id<>actor or o.snapshot->'rollback' is distinct from selection
        or e.protected then raise exception 'rollback_conflict' using errcode='PT409'; end if;
    f:=amux.operation_fence(o);
    select * into sw from amux.app_environment_fc_switches where operation_id=o.id;
    if p_action='not_written' and (proof->'fence' is distinct from f or sw.alias_refused is not true
        or sw.alias_marker_digest is distinct from proof->>'markerDigest') then
      raise exception 'rollback_unknown' using errcode='PT409';
    end if;
    -- Historical receipts prove only this exact actor's request. They carry
    -- no permission to mutate or assert the current serving pointer.
    if o.finished_at is not null then
      if o.state='cancelled' and sw.operation_id is null then
        return jsonb_build_object('cancelled',true,'fence',f);
      end if;
      if sw.request_hash=p_request->>'requestHash' and sw.target_deployment_id=p_deployment
         and sw.phase=o.state and sw.generation=o.generation and sw.actor_id=actor then
        if o.state='succeeded' and sw.result is not null then
          return jsonb_build_object('receipt',sw.result,'fence',f);
        elsif o.state='failed' and sw.alias_refused then
          return jsonb_build_object('failed',true,'fence',f);
        end if;
      end if;
      raise exception 'rollback_conflict' using errcode='PT409';
    end if;
    perform amux.fc_lock(p_user,p_app,p_environment,f);
    if p_action='not_written' then
      if (o.state='pending' and sw.phase='alias'
          and sw.alias_dispatched_at is null
          and sw.request_hash=p_request->>'requestHash' and sw.target_deployment_id=p_deployment
          and sw.source_deployment_id::text=p_request->>'expectedServingId'
          and exists(select from amux.app_environment_fc_versions where environment_id=e.id
            and deployment_id=e.current_deployment_id and version_id=sw.from_version and status='serving'
            and function_id=sw.target->>'functionId')) is not true
        then raise exception 'rollback_unknown' using errcode='PT409'; end if;
      perform amux.fc_reconcile(p_user,p_app,p_environment,f,'read',sw.request_hash);
      update amux.app_environment_fc_switches set phase='failed',finished_at=clock_timestamp() where operation_id=o.id;
      update amux.app_environment_operations set state='failed',finished_at=clock_timestamp(),request_hash=sw.request_hash where id=o.id;
      return jsonb_build_object('failed',true,'fence',f);
    end if;
    if p_action='cancel' then
      -- A lost reservation acknowledgement is not a safe cancellation.
      if exists(select from amux.app_environment_fc_switches where operation_id=o.id)
        then raise exception 'rollback_unknown' using errcode='PT409'; end if;
      update amux.app_environment_operations set state='cancelled',finished_at=clock_timestamp() where id=o.id;
      return jsonb_build_object('cancelled',true,'fence',f);
    end if;
    replay:=true;
  elsif p_action in ('cancel','not_written') then raise exception 'rollback_conflict' using errcode='PT409';
  end if;
  if e.current_deployment_id is null then raise exception 'not_serving' using errcode='PT409'; end if;
  if e.protected then reason:='protected_environment';
  elsif e.current_deployment_id=p_deployment then reason:='serving';
  elsif exists(select from amux.app_environment_operations where environment_id=e.id and finished_at is null
        and id is distinct from o.id) or exists(select from amux.app_environment_drains where app_id=p_app)
    then reason:='busy';
  else
    begin
      selected:=amux.read_fc_deployment(p_user,p_app,e.id,p_deployment);
      live:=amux.read_fc_deployment(p_user,p_app,e.id,e.current_deployment_id);
      if (selected->>'status'='retained' and live->>'status'='serving' and selected->>'source'='deploy'
          and live->>'source'='deploy' and live->'target'=selected->'target') is not true
        then reason:='version_unavailable';
      elsif selected#>>'{evidence,configRef}' is distinct from e.desired_config_ref
          or live#>>'{evidence,configRef}' is distinct from e.desired_config_ref
        then reason:='config_changed';
      end if;
    exception when sqlstate 'PT404' then reason:='version_unavailable';
    end;
  end if;
  if p_action='begin' then
    if reason is not null or e.current_deployment_id::text is distinct from p_request->>'expectedServingId'
      then raise exception 'rollback_blocked' using errcode='PT409'; end if;
    if not replay then
      f:=amux.begin_fc_operation(p_user,p_app,e.id,selected->'target','rollback',k,p_request->>'expectedGeneration');
      update amux.app_environment_operations set snapshot=snapshot||jsonb_build_object('rollback',selection)
        where id=(f->>'operationId')::uuid;
      e.generation:=(f->>'generation')::bigint;
    end if;
  end if;
  return jsonb_build_object('generation',e.generation::text,'bindingRevision',e.binding_revision::text,
    'servingId',e.current_deployment_id,'blocked',reason,'fence',f,'replay',replay,
    'reserved',sw.operation_id is not null,
    'rejectionDigest',case when sw.alias_refused and sw.phase='alias' and sw.alias_dispatched_at is null
      then sw.alias_marker_digest end) ||
    case when reason is not null then '{}'::jsonb else jsonb_build_object(
      'selected',selected,'live',live,
      'app',jsonb_build_object('id',a.id,'type',a.type,'git_remote_url',a.git_remote_url,'git_auth_kind',a.git_auth_kind,
        'infra_profile',a.infra_profile,'oss_bucket',a.oss_bucket,'runtime',a.runtime,'start_spec',a.start_spec,'deployed_type',a.deployed_type),
      'variables',coalesce((select jsonb_agg(jsonb_build_object('key',key,'value',value,'is_secret',is_secret,'ciphertext',ciphertext))
        from amux.app_environment_variables where environment_id=e.id),'[]'::jsonb),
      'manifests',(select jsonb_object_agg(d.id,r.manifest) from amux.app_environment_deployments d
        join amux.app_releases r on r.id=d.release_id and r.app_id=p_app
        where d.environment_id=e.id and d.id in (p_deployment,e.current_deployment_id))) end;
end $$;
