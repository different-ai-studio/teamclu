-- Install under the M1/M2 owner. Only the service-side evidence reader
-- receives the variable rows. Do not grant the underlying table to API roles.
do $$
begin
  if exists(select from unnest(array['environment_id','key','is_secret','value','ciphertext']) c
      where not has_column_privilege(current_user,'amux.app_environment_variables',c,'select'))
    or row_security_active('amux.app_environment_variables'::regclass)
    or not has_column_privilege(current_user,'amux.app_environment_operations','snapshot','update')
    or not has_function_privilege(current_user,'amux.fc_lock(uuid,uuid,uuid,jsonb)','execute')
    then raise exception 'fc_rollback_precheck' using errcode='42501'; end if;
end $$;

-- History is a hint only. A single batched check for this page avoids FC
-- calls, credential access and reads from the application database.
create function amux.fc_rollback_status(p_user uuid,p_app uuid,p_environment uuid,p_deployments uuid[])
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; busy boolean;
begin
  perform amux.environment_operation(p_user,p_app,p_environment,'read','{}');
  if cardinality(p_deployments)>101 then raise exception 'invalid_limit' using errcode='PT400'; end if;
  select * into strict e from amux.app_environments where id=p_environment and app_id=p_app;
  busy:=exists(select from amux.app_environment_operations where environment_id=e.id and finished_at is null)
    or exists(select from amux.app_environment_drains where app_id=p_app);
  return (select coalesce(jsonb_object_agg(d.id,case
    when e.current_deployment_id=d.id then 'serving'
    when e.protected then 'protected_environment'
    when busy then 'busy'
    when d.verified_id is null or v.status is distinct from 'retained' or v.source<>'deploy'
      or live.source is distinct from 'deploy' then 'version_unavailable'
    when d.config_ref is distinct from e.desired_config_ref then 'config_changed'
    else 'available' end),'{}')
    from amux.app_environment_deployments d
    left join amux.app_environment_fc_versions live on live.environment_id=e.id and live.status='serving'
      and live.deployment_id=e.current_deployment_id
    left join amux.app_environment_fc_versions v on v.environment_id=e.id and v.deployment_id=d.id
      and (v.account_id,v.region,v.function_id)=(live.account_id,live.region,live.function_id)
    where d.environment_id=e.id and d.id=any(p_deployments));
end $$;

-- B1 remains the sole owner. The immutable selection, reason and request
-- identity are recorded in the same transaction as its generation increment.
create function amux.fc_rollback(p_user uuid,p_app uuid,p_environment uuid,p_deployment uuid,
  p_action text,p_request jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_environments; o amux.app_environment_operations; a amux.apps;
  actor uuid; k text:='rollback:'||(p_request->>'requestId'); f jsonb; receipt jsonb;
  selected jsonb; live jsonb; reason text; replay boolean:=false;
  selection jsonb:=p_request||jsonb_build_object('deploymentId',p_deployment);
begin
  perform amux.environment_operation(p_user,p_app,p_environment,'read','{}');
  select * into strict e from amux.app_environments where id=p_environment and app_id=p_app for no key update;
  if p_action is null or p_action not in ('read','begin','cancel')
    or (p_request is null and p_action<>'read') or (p_request is not null and
      (p_request-array['requestId','requestHash','expectedGeneration','expectedServingId','previewDigest','reason']='{}'
       and (p_request->>'requestId')::uuid is not null and p_request->>'requestHash' ~ '^[0-9a-f]{64}$'
       and p_request->>'previewDigest' ~ '^[0-9a-f]{64}$' and length(btrim(p_request->>'reason')) between 1 and 500
       and p_request->>'expectedGeneration' ~ '^[0-9]{1,19}$' and (p_request->>'expectedServingId')::uuid is not null) is not true)
    then raise exception 'invalid_rollback' using errcode='PT400'; end if;
  if not exists(select from amux.app_environment_deployments where environment_id=e.id and id=p_deployment)
    then raise exception 'unknown_deployment' using errcode='PT404'; end if;
  if e.current_deployment_id is null then raise exception 'not_serving' using errcode='PT409'; end if;
  a:=amux.runtime_app(p_app,p_environment);
  select id into strict actor from amux.actors where team_id=a.team_id and user_id=p_user;
  select * into o from amux.app_environment_operations where environment_id=e.id and request_key=k for update;
  if found then
    if o.kind<>'rollback' or o.actor_id<>actor or o.snapshot->'rollback' is distinct from selection
        or o.generation<>e.generation or o.binding_revision<>e.binding_revision or e.protected
      then raise exception 'rollback_conflict' using errcode='PT409'; end if;
    f:=amux.operation_fence(o);
    perform amux.fc_lock(p_user,p_app,p_environment,f);
    if o.finished_at is not null then
      select result into receipt from amux.app_environment_fc_switches where operation_id=o.id
        and phase='succeeded' and request_hash=p_request->>'requestHash' and target_deployment_id=p_deployment
        and e.current_deployment_id=p_deployment and o.state='succeeded';
      if not found then raise exception 'rollback_conflict' using errcode='PT409'; end if;
      return jsonb_build_object('receipt',receipt,'fence',f);
    end if;
    if p_action='cancel' then
      -- A lost reservation acknowledgement is not a safe cancellation.
      if exists(select from amux.app_environment_fc_switches where operation_id=o.id)
        then raise exception 'rollback_unknown' using errcode='PT409'; end if;
      update amux.app_environment_operations set state='cancelled',finished_at=clock_timestamp() where id=o.id;
      return '{"cancelled":true}';
    end if;
    replay:=true;
  elsif p_action='cancel' then raise exception 'rollback_conflict' using errcode='PT409';
  end if;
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
    'servingId',e.current_deployment_id,'blocked',reason,'fence',f,'replay',replay) ||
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
revoke all on function amux.fc_rollback(uuid,uuid,uuid,uuid,text,jsonb),
  amux.fc_rollback_status(uuid,uuid,uuid,uuid[]) from public,anon,authenticated;
grant execute on function amux.fc_rollback(uuid,uuid,uuid,uuid,text,jsonb),
  amux.fc_rollback_status(uuid,uuid,uuid,uuid[]) to service_role;
