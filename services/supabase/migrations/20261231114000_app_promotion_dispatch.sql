-- Reserve the C1 attempt via B1, attaching the existing B2 release unchanged.
-- The target Git merge is recorded separately and never replaces sourcePin.
create function amux.prepare_promotion(p_payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  aid uuid:=(p_payload->>'appId')::uuid;
  eid uuid:=(p_payload->>'appEnvironmentId')::uuid;
  xid uuid:=(p_payload->>'executionId')::uuid;
  uid uuid;
  who uuid;
  r amux.app_change_requests;
  m jsonb;
  projection jsonb;
  f jsonb;
  rev text:=p_payload->>'revision';
  region text:=p_payload->>'fcRegion';
  name text:=p_payload->>'fcFunctionName';
begin
  perform amux.check_promotion_session('prepare',p_payload);
  select * into strict r from amux.app_change_requests where id=(p_payload->>'requestId')::uuid;
  select user_id into uid from amux.app_change_executions where id=xid and merge_receipt=r.forge_proof;
  projection:=amux.promotion_target(aid,eid);
  if uid is null or rev is distinct from r.snapshot->>'commitSha'
    or name is distinct from projection->>'fc_function_name' or nullif(region,'') is null
    or coalesce(projection->>'fc_region',region)<>region
    then raise exception 'promotion_conflict' using errcode='PT409'; end if;
  select l.manifest into m from amux.app_releases l join amux.app_release_inputs i on i.release_id=l.id
    where l.id=r.release_id and l.app_id=aid and l.manifest#>>'{artifact,digest}'=r.snapshot->>'artifactDigest'
      and l.manifest#>>'{source,commitSha}'=rev and amux.release_input_matches(l.manifest,i.declaration,i.migrations);
  if not found or not amux.lock_release_object(m#>>'{artifact,locator}')
    then raise exception 'release_unavailable' using errcode='PT409'; end if;
  select actor into strict who from amux.change_member(aid,uid,null);
  insert into amux.promotion_permits(attempt_id,app_id,environment_id,actor_id) values(xid,aid,eid,who);
  insert into amux.fc_write_permits(attempt_id,environment_id,action) values(xid,eid,'begin');
  f:=amux.environment_operation(uid,aid,eid,'begin',jsonb_build_object(
    'kind','deploy','token',p_payload->'token','attemptId',xid,'revision',rev,'gitCommitSha',rev,
    'idempotencyKey','promotion:'||xid,'expectedRevision',amux.read_environment_snapshot(who,aid,eid)->>'revision'));
  perform amux.environment_operation(uid,aid,eid,'upload',f||jsonb_build_object(
    'gitCommitSha',rev,'archiveAttemptId',xid,'useAppCodeDomain',projection->'uses_app_code_domain'));
  perform amux.environment_operation(uid,aid,eid,'uploaded',f||jsonb_build_object(
    'fc_function_name',name,'fc_region',region));
  update amux.app_environment_operations set snapshot=snapshot||jsonb_build_object(
    'promotionId',r.id,'sourcePin',m->'source','configRevision',r.snapshot->'configRef')
    where id=(f->>'operationId')::uuid and state='awaiting_build' and snapshot ? 'fcRelease';
  if not found then raise exception 'versioned_entry_required' using errcode='PT409'; end if;
  update amux.app_environment_deployments set release_id=r.release_id,git_sha=rev,
    artifact_digest=m#>>'{artifact,digest}',config_ref=r.snapshot->>'configRef'
    where environment_id=eid and id=xid and status='running';
  if not found then raise exception 'promotion_conflict' using errcode='PT409'; end if;
  delete from amux.promotion_permits p where p.xid=pg_current_xact_id();
  return jsonb_build_object('fence',f,'configRef',r.snapshot->'configRef',
    'projection',projection||jsonb_build_object('fc_region',region,'deploy_attempt_id',xid));
end $$;

-- Re-validate the real actor, host, authority, release and operation before
-- every RPC. Only these calls can enter the scoped writer, never arbitrary SQL.
create function amux.promotion_dispatch(p_execution jsonb,p_rpc text,p_params jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  aid uuid:=(p_execution->>'appId')::uuid;
  eid uuid:=(p_execution->>'appEnvironmentId')::uuid;
  execution_uid uuid:=(p_execution->>'executionId')::uuid;
  uid uuid;
  o amux.app_environment_operations;
  f jsonb;
  result jsonb:='true';
  step text:=p_params->>'p_step';
  body jsonb:=p_params->'p_input';
begin
  perform amux.check_promotion_session('dispatch',p_execution);
  select user_id into strict uid from amux.app_change_executions where id=execution_uid and merge_receipt is not null;
  select q.* into o from amux.app_environment_operations q
    join amux.actors actor on actor.id=q.actor_id and actor.user_id=uid
    join amux.app_environment_deployments d on d.id=q.attempt_id and d.environment_id=q.environment_id
    join amux.app_change_requests r on r.id=(p_execution->>'requestId')::uuid and r.release_id=d.release_id
    where q.app_id=aid and q.environment_id=eid and q.attempt_id=execution_uid and q.kind='deploy'
      and q.snapshot->>'promotionId'=r.id::text and q.snapshot ? 'fcRelease' and q.finished_at is null
      and d.artifact_digest=r.snapshot->>'artifactDigest' and d.status='running';
  if not found then raise exception 'promotion_conflict' using errcode='PT409'; end if;
  f:=amux.operation_fence(o);
  if (p_rpc in ('fc_candidate','fc_switch','fc_alias_dispatch') and p_params->>'p_user' is distinct from uid::text)
    or (p_rpc in ('fc_candidate','fc_switch','fc_alias_dispatch','read_environment_deploy_target','environment_runtime_secret')
        and p_params->'p_fence' is distinct from f)
    or (p_rpc in ('assert_environment_fence','reserve_environment_database','reserve_environment_function','reserve_environment_storage')
        and (p_params->>'p_op',p_params->>'p_generation') is distinct from (o.id::text,o.generation::text))
    or (p_rpc in ('assert_environment_fence','reserve_environment_storage','fc_candidate','fc_switch','fc_alias_dispatch')
        and (p_params->>'p_app',p_params->>'p_environment') is distinct from (aid::text,eid::text))
    then raise exception 'promotion_conflict' using errcode='PT409'; end if;
  insert into amux.promotion_permits(attempt_id,app_id,environment_id,actor_id) values(execution_uid,aid,eid,o.actor_id);
  case p_rpc
    when 'assert_environment_fence' then perform amux.assert_environment_fence(aid,eid,o.id,o.generation);
    when 'reserve_environment_database' then perform amux.reserve_environment_database(o.id,o.generation,p_params->'p_pin');
    when 'reserve_environment_function' then perform amux.reserve_environment_function(o.id,o.generation,
      p_params->>'p_account',p_params->>'p_region',p_params->>'p_name',p_params->>'p_profile');
    when 'reserve_environment_storage' then perform amux.reserve_environment_storage(aid,eid,o.generation,p_params->'p_pin',o.id);
    when 'read_environment_deploy_target' then result:=amux.read_environment_deploy_target(f);
    when 'environment_runtime_secret' then result:=amux.environment_runtime_secret(f,p_params->>'p_kind',nullif(p_params->'p_candidate','null'));
    when 'fc_candidate' then result:=amux.fc_candidate(uid,aid,eid,f,step,body);
    when 'fc_switch' then result:=amux.fc_switch(uid,aid,eid,f,step,body);
    when 'fc_alias_dispatch' then result:=amux.fc_alias_dispatch(uid,aid,eid,f,step,p_params->>'p_hash',p_params->>'p_digest');
    else raise exception 'forbidden' using errcode='PT403';
  end case;
  delete from amux.promotion_permits p where p.xid=pg_current_xact_id();
  return result;
end $$;
revoke all on function amux.prepare_promotion(jsonb),amux.promotion_dispatch(jsonb,text,jsonb) from public,anon,authenticated;
grant execute on function amux.prepare_promotion(jsonb),amux.promotion_dispatch(jsonb,text,jsonb) to service_role;

-- UI capability and preflight check only. B1 independently enforces the
-- operation fence. A1 still requires a write grant on the app itself.
create function amux.can_direct_deploy(p_user uuid,p_app uuid,p_environment uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare who uuid; multi boolean; s jsonb;
begin
  select x.id,a.multi_environment_enabled_at is not null into who,multi
    from amux.apps a join amux.actors x on x.team_id=a.team_id and x.user_id=p_user
    join amux.app_environment_migrations m on m.app_id=a.id and m.phase='active'
    join amux.app_environments e on e.app_id=a.id and e.id=p_environment
    where a.id=p_app and not a.copy_deployment_pending
      and (a.multi_environment_enabled_at is not null or (m.initial_environment_id=e.id
        and exists(select from amux.app_access_for_user(p_app,p_user) where level in ('admin','write'))));
  if not found then return false; end if;
  s:=amux.read_environment_snapshot(who,p_app,p_environment);
  return coalesce(s @> '{"lifecycle":"active","protected":false,"frozen":false}'
    and coalesce((select mode='direct' from amux.app_change_policies where environment_id=p_environment
      order by revision desc limit 1),true)
    and ((s->>'effectiveRole'='admin' and (multi or exists(
        select from amux.app_access_for_user(p_app,p_user) where level='admin')))
      or (s->>'effectiveRole' in ('write','admin') and amux.direct_write_allowed(p_app,p_environment)
        and (not multi or amux.promotion_installed())))
    and not exists(select from amux.app_environment_drains where app_id=p_app)
    -- A1 upload and finalize still verify the caller's token and attempt.
    and not exists(select from amux.app_lifecycle_operations where app_id=p_app and status<>'succeeded'
      and (multi or kind<>'deploy' or environment_id is distinct from p_environment)),false);
exception when sqlstate 'PT404' or sqlstate 'PT409' then return false;
end $$;
revoke all on function amux.can_direct_deploy(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function amux.can_direct_deploy(uuid,uuid,uuid) to service_role;

-- p_source is internal forge evidence. Null performs only the membership
-- and target preflight. Reacquire all locks after the external lookup.
create or replace function amux.app_work_binding(
  p_user uuid,p_app uuid,p_session uuid,p_environment uuid,p_source jsonb
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  team uuid;
  actor uuid;
  pin amux.app_environment_work_sessions;
  target uuid;
  src jsonb;
begin
  select team_id into team from amux.apps where id=p_app for update;
  perform from amux.sessions where id=p_session and app_id=p_app and team_id=team
    and archived_at is null for update;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  select a.id into actor from amux.session_participants p join amux.actors a on a.id=p.actor_id
    where p.session_id=p_session and a.team_id=team and a.user_id=p_user
      and (exists(select from amux.members where id=a.id and status='active' for share)
        or exists(select from amux.agents where id=a.id and status='active' for share)) for share;
  if not found or not exists(select from amux.app_access_for_user(p_app,p_user)) then
    raise exception 'not_found' using errcode='PT404';
  end if;
  if exists(select from amux.app_agent_sessions where session_id=p_session)
    or exists(select from amux.action_session_scopes where session_id=p_session)
    or exists(select from amux.app_actions where session_id=p_session) then
    raise exception 'runtime_session' using errcode='PT409';
  end if;
  select * into pin from amux.app_environment_work_sessions where session_id=p_session;
  target:=coalesce(p_environment,pin.environment_id);
  if target is null then return null; end if;
  src:=amux.read_app_environment_source(p_user,p_app,target);
  -- A1 retains the application-level floor. In multi mode a live
  -- environment write override can elevate a direct application reader.
  if (not exists(select from amux.apps where id=p_app and multi_environment_enabled_at is not null)
      and not exists(select from amux.app_access_for_user(p_app,p_user) where level in ('admin','write')))
    or coalesce(amux.effective_environment_role(actor,p_app,target),'none') not in ('admin','write') then
    raise exception 'forbidden' using errcode='PT403';
  end if;
  if exists(select from amux.app_environment_drains where app_id=p_app)
    or coalesce((select frozen from amux.app_environment_cutovers where app_id=p_app order by generation desc limit 1),false)
    or exists(select from amux.app_lifecycle_operations where app_id=p_app and status<>'succeeded')
    or exists(select from amux.app_environment_operations where environment_id=target and kind='undeploy' and finished_at is null)
    or (pin.session_id is not null and (pin.app_id,pin.environment_id,pin.branch,pin.binding_revision::text)
        is distinct from (p_app,target,src->>'branch',src->>'bindingRevision')) then
    raise exception 'stale_work_binding' using errcode='PT409';
  end if;
  if p_source is not null then
    if p_environment is null or nullif(p_source->>'repositoryId','') is null
      or (p_source->>'branch',p_source->>'bindingRevision') is distinct from (src->>'branch',src->>'bindingRevision')
      or (pin.session_id is not null and pin.repository_id<>p_source->>'repositoryId') then
      raise exception 'stale_work_source' using errcode='PT409';
    end if;
    if pin.session_id is null then
      insert into amux.app_environment_work_sessions
        values(p_session,p_app,target,p_source->>'repositoryId',src->>'branch',(src->>'bindingRevision')::bigint)
        returning * into pin;
    end if;
  end if;
  if pin.session_id is null then return null; end if;
  return jsonb_build_object('sessionId',p_session,'appId',p_app,'appEnvironmentId',target,
    'repositoryId',pin.repository_id,'branch',pin.branch,'bindingRevision',pin.binding_revision::text);
end $$;
