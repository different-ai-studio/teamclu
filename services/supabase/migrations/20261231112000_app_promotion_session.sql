-- Short-lived preflight only. No merge, traffic switch or deployment authority.
-- Serialize both directions of session classification on the same row.
create function amux.reject_promotion_session() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform from amux.sessions where id=new.session_id for update;
  if exists(select from amux.app_change_executions where session_id=new.session_id) then
    raise exception 'promotion_session' using errcode='23505';
  end if;
  return new;
end $$;
revoke all on function amux.reject_promotion_session() from public,anon,authenticated,service_role;
create trigger reject_promotion_session before insert or update of session_id on amux.app_agent_sessions
  for each row execute function amux.reject_promotion_session();
create trigger reject_promotion_session before insert or update of session_id on amux.action_session_scopes
  for each row execute function amux.reject_promotion_session();
create trigger reject_promotion_session before insert or update of session_id on amux.app_environment_work_sessions
  for each row execute function amux.reject_promotion_session();

-- FC supplies authenticated userId and independently verifies the live host.
-- generation identifies the delegation. Target generation (possibly zero)
-- remains pinned separately in the approved request snapshot.
create function amux.check_promotion_session(p_action text,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  aid uuid:=(p_payload->>'appId')::uuid;
  eid uuid:=(p_payload->>'appEnvironmentId')::uuid;
  uid uuid:=(p_payload->>'userId')::uuid;
  req uuid:=(p_payload->>'requestId')::uuid;
  xid uuid:=(p_payload->>'executionId')::uuid;
  bot uuid:=(p_payload->>'agentId')::uuid;
  sid uuid:=(p_payload->>'sessionId')::uuid;
  device text:=p_payload->>'deviceId';
  host text:=p_payload->>'hostGenerationId';
  r amux.app_change_requests;
  x amux.app_change_executions;
  prev amux.app_change_executions;
  pol amux.app_change_policies;
  e amux.app_environments;
  team uuid;
  human uuid;
  who uuid;
  rights text;
  daemon uuid;
  permission text;
  authority text;
  created timestamptz;
  ts timestamptz;
  n integer;
begin
  if p_action is null or p_action not in ('issue','verify','revoke','prepare','dispatch') or uid is null or xid is null
    then raise exception 'invalid_request' using errcode='PT400'; end if;
  perform amux.lock_environment_snapshots(array[aid],array[eid]);
  select * into r from amux.app_change_requests where id=req and app_id=aid and environment_id=eid for update;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  if p_action='revoke' then
    -- Revocation remains possible after loss of access or baseline drift.
    update amux.app_change_executions set ended_at=coalesce(ended_at,clock_timestamp()),error_code='revoked'
      where id=xid and request_id=req and user_id=uid and identity_only
        and (ended_at is null or error_code='revoked');
    if not found then raise exception 'forbidden' using errcode='PT403'; end if;
    return '{"revoked":true}'::jsonb;
  end if;

  select * into x from amux.app_change_executions where request_id=req and ended_at is null for update;
  if p_action<>'issue' then
    if x.id is null or x.identity_only<>(p_action='verify') or (x.id,x.agent_id,x.session_id,x.device_id,x.host_generation_id,x.agent_user_id)
      is distinct from (xid,bot,sid,device,host,uid)
      then raise exception 'forbidden' using errcode='PT403'; end if;
    human:=x.user_id;
  else
    human:=uid;
  end if;
  select team_id into team from amux.apps where id=aid and not copy_deployment_pending;
  select * into e from amux.app_environments where id=eid and lifecycle='active' and not frozen;
  select * into pol from amux.app_change_policies where environment_id=eid order by revision desc limit 1;
  if not found then
    pol.revision:=0;
    pol.mode:='direct';
  end if;
  if team is null or e.id is null or r.state<>(case when p_action in ('prepare','dispatch') then 'running' else 'ready' end) or r.kind<>'promotion'
    or r.target_sha is null or r.forge_proof->>'targetSha' is distinct from r.target_sha
    or r.forge_proof->>'requestId' is distinct from req::text
    or (pol.mode<>'direct')<>e.protected
    or (r.snapshot->>'bindingRevision',r.snapshot->>'generation',r.snapshot->>'targetDeploymentId',
        r.snapshot->>'configRef',r.snapshot->>'policyRevision',r.snapshot->>'mode',r.snapshot->>'targetBranch')
       is distinct from (e.binding_revision::text,(e.generation-(p_action='dispatch')::int)::text,e.current_deployment_id::text,
        e.desired_config_ref,pol.revision::text,pol.mode,e.branch)
    or not exists(select from amux.app_environment_migrations where app_id=aid and phase='active' for share)
    or coalesce((select frozen from amux.app_environment_cutovers where app_id=aid order by generation desc limit 1 for share),false)
    or exists(select from amux.app_lifecycle_operations where app_id=aid and status<>'succeeded')
    or exists(select from amux.app_environment_drains where app_id=aid)
    or (p_action='dispatch' and e.latest_attempt_id is distinct from x.id)
    or exists(select from amux.app_environment_operations where environment_id=eid and finished_at is null
      and (p_action<>'dispatch' or attempt_id is distinct from x.id))
    or not exists(select from amux.app_release_references where release_id=r.release_id and reference_id=req and kind='approval')
    or not exists(select from amux.app_environments s where s.id=r.source_environment_id and s.app_id=aid
      and s.lifecycle='active' and not s.frozen and s.branch=r.snapshot->>'sourceBranch'
      and s.binding_revision::text=r.snapshot->>'sourceBindingRevision'
      and amux.effective_environment_role(r.actor_id,aid,s.id) in ('write','admin') for share)
    then raise exception 'request_stale' using errcode='PT409'; end if;

  select actor,level into who,rights from amux.change_member(aid,human,null);
  if pol.mode='approval_required' and r.decision='approve' and who=r.decided_by
    and amux.effective_environment_role(who,aid,eid)='admin' and who<>r.actor_id and r.expires_at is not null then
    authority:='approver';
  elsif pol.mode in ('direct','promotion_only') and r.decision is null
    and (amux.effective_environment_role(who,aid,eid)='admin'
      or (pol.mode='direct' and amux.effective_environment_role(who,aid,eid)='write')) then
    authority:='publisher';
  end if;
  if authority is null or coalesce(rights,'none')='none' or coalesce(btrim(device),'')=''
    or coalesce(btrim(host),'')='' then raise exception 'forbidden' using errcode='PT403'; end if;

  select created_at into created from amux.sessions where id=sid and team_id=team and app_id=aid
    and created_by_actor_id=who and (primary_agent_id is null or primary_agent_id=bot)
    and archived_at is null and parent_session_id is null and gateway_key is null
    and source='user' and cron_job_id is null and idea_id is null for update;
  if not found or exists(select from amux.app_agent_sessions where session_id=sid)
    or exists(select from amux.action_session_scopes where session_id=sid)
    or exists(select from amux.app_actions where session_id=sid)
    or exists(select from amux.app_environment_work_sessions where session_id=sid)
    then raise exception 'forbidden' using errcode='PT403'; end if;
  perform from amux.session_participants where session_id=sid for share;
  if (select count(*)<>2 or not bool_or(actor_id=who) or not bool_or(actor_id=bot)
      from amux.session_participants where session_id=sid)
    then raise exception 'forbidden' using errcode='PT403'; end if;
  select a.user_id,case when g.owner_member_id=who then 'owner' else amux.effective_agent_permission(bot,who) end
    into daemon,permission from amux.agents g join amux.actors a on a.id=g.id
    where a.team_id=team and a.actor_type='agent' and g.id=bot and g.status='active' and g.device_id=device for share;
  if daemon is null or daemon=human or coalesce(permission,'') not in ('owner','admin','prompt')
    or (p_action<>'issue' and daemon<>uid) then raise exception 'forbidden' using errcode='PT403'; end if;

  ts:=clock_timestamp();
  if r.expires_at<=ts or (p_action='verify' and x.expires_at<=ts)
    then raise exception 'expired' using errcode='PT403'; end if;
  if p_action='issue' then
    select * into prev from amux.app_change_executions where session_id=sid order by attempt desc limit 1;
    if (prev.id is null and created not between ts-interval '10 minutes' and ts)
      or (prev.id is not null and ((prev.request_id,prev.user_id,prev.agent_id,prev.agent_user_id)
        is distinct from (req,human,bot,daemon) or prev.expires_at>ts or prev.error_code is not null))
      or (x.id is not null and (x.user_id<>human or not x.identity_only))
      then raise exception 'session_conflict' using errcode='PT409'; end if;
    update amux.app_change_executions set ended_at=ts,
      error_code=case when expires_at>ts then 'replaced' end where id=x.id;
    select coalesce(max(attempt),0)+1 into n from amux.app_change_executions where request_id=req;
    insert into amux.app_change_executions(id,request_id,attempt,user_id,agent_id,session_id,
        generation,started_at,expires_at,device_id,host_generation_id,agent_user_id,identity_only)
      values(xid,req,n,human,bot,sid,n,ts,least(ts+interval '60 seconds',r.expires_at),device,host,daemon,true)
      returning * into x;
  end if;
  return jsonb_build_object('assignment',jsonb_build_object(
    'teamId',team,'appId',aid,'environmentId',eid,'requestId',req,'executionId',x.id,'userId',human,
    'agentId',bot,'sessionId',sid,'deviceId',device,'hostGenerationId',host,'generation',x.generation::text,
    'attempt',x.attempt,'digest',r.digest),'authority',authority,'access',permission,'active',true,'reachable',true,
    'executionExpiresAt',floor(extract(epoch from x.expires_at)*1000)::bigint,
    'approvalExpiresAt',floor(extract(epoch from r.expires_at)*1000)::bigint);
end $$;
revoke all on function amux.check_promotion_session(text,jsonb) from public,anon,authenticated,service_role;

create function amux.app_promotion_session(p_action text,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if p_action is null or p_action not in ('issue','verify','revoke')
    then raise exception 'invalid_request' using errcode='PT400'; end if;
  return amux.check_promotion_session(p_action,p_payload);
end $$;
revoke all on function amux.app_promotion_session(text,jsonb) from public,anon,authenticated;
grant execute on function amux.app_promotion_session(text,jsonb) to service_role;
