-- Keep the exact UTF-8 bytes hashed by artifact-proof.ts. jsonb's rendering
-- changes whitespace, key ordering and numbers. Only Cloud may read via claim.
create table amux.app_release_inputs (
  release_id uuid primary key references amux.app_releases(id) on delete cascade,
  declaration text not null check (jsonb_typeof(declaration::jsonb)='object'),
  migrations text not null check (jsonb_typeof(migrations::jsonb)='array')
);
alter table amux.app_release_inputs enable row level security;
revoke all on amux.app_release_inputs from public,anon,authenticated,service_role;

create function amux.release_input_matches(m jsonb,d text,s text) returns boolean
language sql immutable set search_path=pg_catalog as $$
 select coalesce(m->>'declarationDigest'='sha256:'||encode(sha256(convert_to(d,'UTF8')),'hex')
    and m->>'migrationDigest'='sha256:'||encode(sha256(convert_to(s,'UTF8')),'hex'),false)
$$;
revoke all on function amux.release_input_matches(jsonb,text,text) from public,anon,authenticated,service_role;

create function amux.seal_release_inputs(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb,
  p_manifest jsonb,p_config_revision text,p_declaration text,p_migrations text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare receipt jsonb; rid uuid;
begin
  if not amux.release_input_matches(p_manifest,p_declaration,p_migrations)
    or jsonb_typeof(p_declaration::jsonb) is distinct from 'object'
    or jsonb_typeof(p_migrations::jsonb) is distinct from 'array'
    then raise exception 'invalid_release_inputs' using errcode='PT409'; end if;
  receipt:=amux.seal_release(p_user,p_app,p_environment,p_fence,p_manifest,p_config_revision);
  rid:=(receipt->>'releaseId')::uuid;
  insert into amux.app_release_inputs values(rid,p_declaration,p_migrations) on conflict do nothing;
  if not exists(select from amux.app_release_inputs where release_id=rid
     and declaration=p_declaration and migrations=p_migrations)
    then raise exception 'release_inputs_conflict' using errcode='PT409'; end if;
  return receipt;
end $$;
revoke all on function amux.seal_release_inputs(uuid,uuid,uuid,jsonb,jsonb,text,text,text) from public,anon,authenticated;
grant execute on function amux.seal_release_inputs(uuid,uuid,uuid,jsonb,jsonb,text,text,text) to service_role;

alter table amux.app_change_executions add column merge_receipt jsonb;

-- A promotion permit exists only inside one service-side RPC. No API role
-- can write it, set a GUC to reproduce it, or reuse it between transactions.
create table amux.promotion_permits (
  xid xid8 primary key default pg_current_xact_id(),
  attempt_id uuid not null references amux.app_change_executions(id),
  app_id uuid not null, environment_id uuid not null, actor_id uuid not null
);
alter table amux.promotion_permits enable row level security;
revoke all on amux.promotion_permits from public,anon,authenticated,service_role;

create function amux.promotion_permitted(aid uuid,eid uuid,actor uuid,attempt uuid)
returns boolean language sql volatile security definer set search_path=pg_catalog as $$
 select exists(select from amux.promotion_permits p where p.xid=pg_current_xact_id_if_assigned()
   and (p.app_id,p.environment_id,p.actor_id,p.attempt_id)=(aid,eid,actor,attempt))
$$;
create function amux.direct_write_allowed(aid uuid,eid uuid) returns boolean
language sql volatile security definer set search_path=pg_catalog as $$
 select exists(select from amux.app_environments where app_id=aid and id=eid and not protected)
   and coalesce((select mode='direct' from amux.app_change_policies where environment_id=eid
      order by revision desc limit 1),true)
   and not exists(select from amux.app_environment_gateways where app_id=aid)
   and not exists(select from amux.environment_gateway_dependencies where app_id=aid)
   and not exists(select from amux.app_api_enrollments where app_id=aid)
$$;
revoke all on function amux.promotion_permitted(uuid,uuid,uuid,uuid),amux.direct_write_allowed(uuid,uuid)
  from public,anon,authenticated,service_role;
do $grant$
declare legacy name;
begin
  select pg_get_userbyid(proowner) into strict legacy from pg_proc
    where oid='amux.environment_operation(uuid,uuid,uuid,text,jsonb)'::regprocedure;
  if legacy in ('anon','authenticated','service_role') then raise exception 'unexpected_b1_owner'; end if;
  execute format('grant execute on function amux.promotion_permitted(uuid,uuid,uuid,uuid),amux.direct_write_allowed(uuid,uuid) to %I',legacy);
end $grant$;

-- Claim consumes the short-lived delegation once. Recording observations
-- after expiry is allowed only for that execution and confers no write lease.
create function amux.app_promotion_execution(p_action text,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog set timezone='UTC' as $$
declare
  aid uuid:=(p_payload->>'appId')::uuid;
  eid uuid:=(p_payload->>'appEnvironmentId')::uuid;
  req uuid:=(p_payload->>'requestId')::uuid;
  xid uuid:=(p_payload->>'executionId')::uuid;
  proof jsonb:=p_payload->'forgeProof';
  r amux.app_change_requests;
  x amux.app_change_executions;
  pending amux.app_environment_operations;
  verified jsonb;
  projection jsonb;
  remote jsonb;
  m jsonb;
  d text;
  s text;
begin
  if p_action is null or p_action not in ('claim','before_merge','merged','released','failed','review','hold')
    then raise exception 'invalid_request' using errcode='PT400'; end if;
  if p_action='claim' then
    verified:=amux.app_promotion_session('verify',p_payload);
  else
    perform amux.lock_environment_snapshots(array[aid],array[eid]);
  end if;
  select * into r from amux.app_change_requests where id=req and app_id=aid and environment_id=eid for update;
  select * into x from amux.app_change_executions where id=xid and request_id=req and ended_at is null for update;
  if r.id is null or x.id is null or r.kind<>'promotion'
    or (x.agent_user_id,x.agent_id,x.session_id,x.device_id,x.host_generation_id) is distinct from
       ((p_payload->>'userId')::uuid,(p_payload->>'agentId')::uuid,(p_payload->>'sessionId')::uuid,
        p_payload->>'deviceId',p_payload->>'hostGenerationId')
    then raise exception 'forbidden' using errcode='PT403'; end if;

  if p_action='claim' then
    projection:=amux.promotion_target(aid,eid);
    select jsonb_build_object('remoteUrl',remote_url,'authKind',auth_kind) into remote
      from amux.app_forge_repos where app_id=aid and auth_kind='gitea_deploy_key' and btrim(remote_url)<>'';
    select l.manifest,i.declaration,i.migrations into m,d,s from amux.app_releases l
      join amux.app_release_inputs i on i.release_id=l.id
      where l.app_id=aid and l.id=r.release_id and l.manifest#>>'{artifact,kind}'='zip'
        and l.manifest#>>'{artifact,digest}'=r.snapshot->>'artifactDigest'
        and l.manifest#>>'{source,repositoryId}' like 'gitea:%'
        and not exists(select from amux.app_release_reclaim_claims where release_id=l.id);
    if remote is null or not amux.release_input_matches(m,d,s)
      then raise exception 'release_inputs_unavailable' using errcode='PT409'; end if;
    if exists(select from amux.app_change_requests where environment_id=eid and state='running')
      then raise exception 'execution_in_progress' using errcode='PT409'; end if;
    update amux.app_change_executions set identity_only=false where id=xid;
    update amux.app_change_requests set state='running' where id=req returning * into r;
    return jsonb_build_object('request',amux.change_request_json(r),'remote',remote,
      'projection',projection,'manifest',m,'declaration',d::jsonb,'migrations',s::jsonb,
      'authority',verified->'authority','userId',x.user_id);
  end if;
  if x.identity_only or r.state<>'running' then raise exception 'execution_conflict' using errcode='PT409'; end if;
  if p_action='before_merge' then
    if x.merge_receipt is not null then raise exception 'execution_conflict' using errcode='PT409'; end if;
    perform amux.check_promotion_session('prepare',p_payload);
    perform amux.promotion_target(aid,eid);
    return '{"allowed":true}'::jsonb;
  end if;
  if p_action='merged' then
    perform amux.check_promotion_session('prepare',p_payload);
    if x.merge_receipt is not null or not coalesce(
      (r.forge_proof->>'state'='contained' and proof=r.forge_proof)
      or (r.forge_proof->>'state'='open' and proof->>'state'='merged' and proof->>'mergeSha' ~ '^[0-9a-f]{40}$'
        and proof-array['state','mergeSha']=r.forge_proof-array['state','mergeSha']),false)
      then raise exception 'forge_proof_conflict' using errcode='PT409'; end if;
    update amux.app_change_executions set merge_receipt=proof where id=xid;
    update amux.app_change_requests set forge_proof=proof where id=req returning * into r;
    return amux.change_request_json(r);
  end if;

  -- A provider write is impossible before C1's claim commits. Reclaim
  -- only that exact pre-claim attempt while holding the same B1 locks.
  -- No timeout or missing provider reply ever unlocks a deploying writer.
  if p_action in ('hold','failed') and x.merge_receipt is not null then
    select o.* into pending from amux.app_environment_operations o
      join amux.app_environments e on e.id=o.environment_id and e.app_id=o.app_id
      join amux.actors a on a.id=o.actor_id and a.user_id=x.user_id
      where o.app_id=aid and o.environment_id=eid and o.attempt_id=xid and e.latest_attempt_id=xid
        and o.generation=e.generation and o.binding_revision=e.binding_revision
        and o.state='awaiting_build' and o.finished_at is null and o.request_hash is null
        and o.lease_until>clock_timestamp() and o.snapshot->>'promotionId'=req::text
        and o.snapshot ? 'fcRelease' and not exists(
          select from amux.app_environment_fc_switches sw where sw.operation_id=o.id)
      for update of o;
    if found then
      insert into amux.promotion_permits(attempt_id,app_id,environment_id,actor_id)
        values(xid,aid,eid,pending.actor_id);
      perform amux.environment_operation(x.user_id,aid,eid,'buildFailed',amux.operation_fence(pending));
      delete from amux.promotion_permits p where p.xid=pg_current_xact_id();
    end if;
  end if;

  -- Never accept a caller's assertion of success. executionId is the reserved
  -- attempt UUID. Only the matching B1 verified serving pointer can close it.
  if p_action='released' then
    if x.merge_receipt is null or p_payload->>'attemptId' is distinct from xid::text or not exists(
      select from amux.app_environments e
      join amux.app_environment_deployments dep on dep.environment_id=e.id and dep.verified_id=e.current_deployment_id
      join amux.app_environment_operations o on o.app_id=e.app_id and o.environment_id=e.id and o.attempt_id=dep.id
      join amux.actors actor on actor.id=o.actor_id and actor.user_id=x.user_id
      where e.id=eid and e.app_id=aid and e.lifecycle='active' and e.latest_attempt_id=xid
        and e.generation=(r.snapshot->>'generation')::bigint+1 and dep.id=xid
        and dep.status='succeeded' and dep.verified_at is not null and dep.generation=e.generation
        and dep.artifact_digest=r.snapshot->>'artifactDigest' and dep.release_id=r.release_id
        and o.snapshot->>'promotionId'=req::text
        and exists(select from amux.app_environment_fc_switches sw join amux.app_environment_fc_versions v
          on v.environment_id=sw.environment_id and v.version_id=sw.to_version and v.status='serving'
          where sw.operation_id=o.id and sw.phase='succeeded' and v.deployment_id=dep.id)
        and o.kind='deploy' and o.state='succeeded' and o.finished_at is not null and o.generation=e.generation)
      then raise exception 'deployment_unverified' using errcode='PT409'; end if;
    delete from amux.app_release_references where release_id=r.release_id and reference_id=req and kind='approval';
  end if;
  update amux.app_change_executions set ended_at=clock_timestamp(),
    error_code=case when p_action<>'released' then p_action end,
    receipt_ids=case when p_action='released' then array[xid] else receipt_ids end where id=xid;
  update amux.app_change_requests set state=case when p_action='released' then 'released' else 'incomplete' end
    where id=req returning * into r;
  return amux.change_request_json(r);
end $$;
revoke all on function amux.app_promotion_execution(text,jsonb) from public,anon,authenticated;
grant execute on function amux.app_promotion_execution(text,jsonb) to service_role;

-- The existing C1 owner retains both functions and their ACL. Non-deploy
-- operations continue to authorize through the original admin gate.
create or replace function amux.begin_fc_release(p_user uuid,p_app uuid,p_environment uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare f jsonb; attempt uuid:=(p_input->>'attemptId')::uuid; scoped boolean;
begin
  -- Acquire the same peer/app locks in B1 order. B1's generic read is
  -- intentionally closed to legacy gateway associations, while a deploy
  -- may pass the dedicated scope and authorization checks during begin.
  scoped:=amux.app_api_b1_lock(p_app,p_environment);
  if scoped or exists(select from amux.environment_gateway_dependencies where app_id=p_app) then
    if p_input->>'kind' is distinct from 'deploy' or not exists(
      select from amux.app_environments where app_id=p_app and id=p_environment and not protected)
      or amux.read_fc_mode(p_app,p_environment)<>'legacy' then
      raise exception 'fc_operation_blocked' using errcode='PT409';
    end if;
    return amux.begin_environment_release(p_user,p_app,p_environment,p_input);
  end if;
  perform amux.environment_operation(p_user,p_app,p_environment,
    case when exists(select from amux.actors x join amux.apps a on a.team_id=x.team_id
      where a.id=p_app and x.user_id=p_user and amux.effective_environment_role(x.id,p_app,p_environment)='write')
      then 'deployRead' else 'read' end,'{}');
  if p_input->>'kind' is distinct from 'deploy' or (p_input#>>'{sourcePin,repositoryId}' like 'gitea:%') is not true
    or exists(select from amux.app_environments e where e.id=p_environment and
      (e.protected or amux.read_fc_mode(p_app,p_environment)='adopting'))
    then raise exception 'fc_operation_blocked' using errcode='PT409'; end if;
  insert into amux.fc_write_permits(attempt_id,environment_id,action) values(attempt,p_environment,'begin');
  f:=amux.begin_environment_release(p_user,p_app,p_environment,p_input);
  delete from amux.fc_write_permits where attempt_id=attempt;
  if not exists(select from amux.app_environment_operations where id=(f->>'operationId')::uuid and snapshot ? 'fcRelease')
    then raise exception 'versioned_entry_required' using errcode='PT409'; end if;
  return f;
end $$;

create or replace function amux.fc_lock(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb)
returns amux.app_environment_operations language plpgsql set search_path=pg_catalog as $$
declare o amux.app_environment_operations;
begin
  perform amux.environment_operation(p_user,p_app,p_environment,
    case when exists(select from amux.actors x join amux.apps a on a.team_id=x.team_id
      where a.id=p_app and x.user_id=p_user and amux.effective_environment_role(x.id,p_app,p_environment)='write')
      then 'deployRead' else 'read' end,'{}');
  perform from amux.app_environments where app_id=p_app and id=p_environment for no key update;
  if not found or exists(select from amux.environment_gateway_dependencies where app_id=p_app)
    or exists(select from amux.app_environment_gateways where app_id=p_app)
    then raise exception 'fc_operation_blocked' using errcode='PT409'; end if;
  select q.* into o from amux.app_environment_operations q join amux.actors a on a.id=q.actor_id
    join amux.app_environments e on e.id=q.environment_id and e.generation=q.generation and e.binding_revision=q.binding_revision
    where q.environment_id=p_environment and q.app_id=p_app and a.user_id=p_user and amux.operation_fence(q)=p_fence
      and ((q.kind='deploy' and q.snapshot ? 'fcRelease') or q.kind in ('rollback','adopt')) for update of q;
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  if (o.snapshot ? 'promotionId' or exists(select from amux.app_environments where id=p_environment and protected))
    and not amux.promotion_permitted(p_app,p_environment,o.actor_id,o.attempt_id)
    then raise exception 'fc_operation_blocked' using errcode='PT409'; end if;
  if o.kind<>'deploy' and amux.effective_environment_role(o.actor_id,p_app,p_environment)<>'admin'
    then raise exception 'forbidden' using errcode='PT403'; end if;
  if o.finished_at is null then perform amux.assert_environment_fence(p_app,p_environment,o.id,o.generation); end if;
  return o;
end $$;
