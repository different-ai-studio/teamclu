-- Append-only history. The latest revision is authoritative under the B1 app lock.
create table amux.app_change_policies (
  app_id uuid not null,
  environment_id uuid not null,
  revision integer not null check (revision>0),
  mode text not null check (mode in ('direct','promotion_only','approval_required')),
  sources uuid[] not null,
  changed_by uuid not null,
  changed_at timestamptz not null default clock_timestamp(),
  previous jsonb not null,
  primary key(environment_id,revision),
  foreign key(app_id,environment_id) references amux.app_environments(app_id,id) on delete cascade
);
alter table amux.app_change_policies enable row level security;
revoke all on amux.app_change_policies from public,anon,authenticated,service_role;

-- Resolve only direct application members. A delegated or agent identity
-- cannot become a reviewer by inheriting the owner's grants.
create function amux.change_member(aid uuid,uid uuid,mid uuid)
returns table(actor uuid,level text) language sql set search_path=pg_catalog as $$
 select x.id,case when x.user_id=a.created_by_user_id then 'admin'
   else amux.environment_member_level(a.id,x.id,x.user_id) end
 from amux.apps a join amux.actors x on x.team_id=a.team_id
 join amux.members m on m.id=x.id and m.status='active'
 where a.id=aid and x.actor_type='member' and x.user_id is not null
   and (x.user_id=uid or x.id=mid) for share of x,m
$$;
revoke all on function amux.change_member(uuid,uuid,uuid) from public,anon,authenticated,service_role;

-- Both entry points must be installed as one original-owner transaction.
create function amux.promotion_installed() returns boolean language sql stable set search_path=pg_catalog as $$
 select count(*)=2 and bool_and(position('amux.promotion_permitted(' in prosrc)>0)
 from pg_proc where oid in ('amux.environment_operation(uuid,uuid,uuid,text,jsonb)'::regprocedure,
    'amux.assert_environment_fence(uuid,uuid,uuid,bigint)'::regprocedure)
$$;
revoke all on function amux.promotion_installed() from public,anon,authenticated,service_role;

-- Do not merge a business PR if this target cannot run the versioned path.
create function amux.promotion_target(aid uuid,eid uuid) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare a amux.apps:=amux.runtime_app(aid,eid); e amux.app_environments; fname text;
begin
  select * into e from amux.app_environments where id=eid and app_id=aid;
  if a.id is null or a.multi_environment_enabled_at is null or e.lifecycle<>'active' or e.frozen
    or exists(select from amux.environment_gateway_dependencies where app_id=aid)
    or exists(select from amux.app_environment_gateways where app_id=aid)
    or exists(select from amux.app_api_enrollments where app_id=aid)
    or not exists(select from amux.app_secret_mode where singleton and enabled for share)
    or not amux.promotion_installed()
    or (e.current_deployment_id is null and (amux.read_fc_mode(aid,eid)<>'legacy' or a.fc_endpoint is not null
      or exists(select from amux.app_environment_bindings where environment_id=eid and purpose in ('trigger','function'))))
    or (e.current_deployment_id is not null and (amux.read_fc_mode(aid,eid)<>'stable' or a.fc_endpoint is null
      or not exists(select from amux.app_environment_fc_versions where environment_id=eid and status='serving'
        and deployment_id=e.current_deployment_id and function_name=a.fc_function_name)))
    then raise exception 'promotion_target_unavailable' using errcode='PT409'; end if;
  fname:=coalesce(a.fc_function_name,case a.function_naming_mode when 'environment_code' then e.code
    when 'app_code' then a.app_code end);
  if nullif(fname,'') is null then raise exception 'promotion_target_unavailable' using errcode='PT409'; end if;
  return to_jsonb(a)||jsonb_build_object('environment_code',e.code,'fc_function_name',fname);
end $$;
revoke all on function amux.promotion_target(uuid,uuid) from public,anon,authenticated,service_role;

create function amux.promotion_target_ready(aid uuid,eid uuid) returns boolean
language plpgsql set search_path=pg_catalog as $$
begin
  if not amux.promotion_installed() then return false; end if;
  perform amux.promotion_target(aid,eid);
  return true;
exception when sqlstate 'PT409' or sqlstate 'PT404' then return false;
end $$;
revoke all on function amux.promotion_target_ready(uuid,uuid) from public,anon,authenticated,service_role;

create function amux.app_change_request(p_action text,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog set timezone='UTC' as $$
declare
  aid uuid:=(p_payload->>'appId')::uuid;
  eid uuid:=(p_payload->>'appEnvironmentId')::uuid;
  uid uuid:=(p_payload->>'userId')::uuid;
  src uuid:=(p_payload->>'sourceEnvironmentId')::uuid;
  rid uuid:=(p_payload->>'releaseId')::uuid;
  who uuid;
  rights text;
  target_role text;
  e amux.app_environments;
  d amux.app_environment_deployments;
  r amux.app_change_requests;
  pol amux.app_change_policies;
  policy jsonb;
  candidate text:=p_payload->>'mode';
  allowed_sources uuid[];
  publisher boolean;
  editable boolean;
  paths uuid[];
  k text:=p_payload->>'kind';
  body text:=p_payload->>'markdown';
  idem text:=p_payload->>'idempotencyKey';
  response text:=p_payload->>'decision';
  proof jsonb:=p_payload->'forgeProof';
  sha text:=p_payload->>'targetSha';
  release_manifest jsonb;
  snap jsonb;
  ts timestamptz;
  reviewer boolean;
  remote jsonb;
begin
  if p_action is null or p_action not in ('targets','remote','policy','list','detail','submit','decide','pin','attach')
    or uid is null then raise exception 'invalid_request' using errcode='PT400'; end if;
  if p_action='targets' then
    perform from amux.apps where id=aid for no key update;
  else
    perform amux.lock_environment_snapshots(array[aid],array[eid]);
  end if;
  select actor,level into who,rights from amux.change_member(aid,uid,null);
  if rights is null or rights='none' then raise exception 'not_found' using errcode='PT404'; end if;
  -- Review and source-path authority do not confer runtime visibility.
  -- Resolve only the newest policy per target, never a superseded grant.
  if p_action='targets' then
    if not exists(select from amux.app_environment_migrations where app_id=aid and phase='active' for share)
      then raise exception 'not_found' using errcode='PT404'; end if;
    return jsonb_build_object('items',coalesce((
      select jsonb_agg(jsonb_build_object('appEnvironmentId',t.id,'name',t.name,
        'bindingRevision',t.binding_revision::text) order by t.id)
      from amux.app_environments t cross join lateral (
        select p.sources from amux.app_change_policies p
        where p.environment_id=t.id order by p.revision desc limit 1
      ) current_policy
      where t.app_id=aid and t.lifecycle='active' and (amux.effective_environment_role(who,aid,t.id)='admin'
        or exists(select from unnest(current_policy.sources) x where amux.effective_environment_role(who,aid,x) in ('write','admin')))
    ),'[]'));
  end if;
  select * into e from amux.app_environments where id=eid and app_id=aid and lifecycle='active';
  if not found or not exists(select from amux.app_environment_migrations where app_id=aid and phase='active' for share)
    then raise exception 'not_found' using errcode='PT404'; end if;
  target_role:=amux.effective_environment_role(who,aid,eid);
  select * into pol from amux.app_change_policies where environment_id=eid order by revision desc limit 1;
  if not found then
    pol.revision:=0;
    pol.mode:=case when e.protected then 'approval_required' else 'direct' end;
    pol.sources:='{}';
  end if;
  reviewer:=target_role='admin';
  publisher:=reviewer or (pol.mode='direct' and not e.protected and target_role='write');
  allowed_sources:=array(select t.id from amux.app_environments t
    where t.app_id=aid and t.id<>eid and t.lifecycle='active' and not t.frozen
      and (t.id=any(pol.sources) or (pol.mode='direct' and cardinality(pol.sources)=0 and publisher))
      and amux.effective_environment_role(who,aid,t.id) in ('write','admin') order by t.id);
  -- A legacy protected target has no C2 provenance. Never downgrade it.
  -- Existing C2 protection can be removed even after the deployment target
  -- stops qualifying, but never while an outcome remains unresolved.
  editable:=p_action in ('list','policy') and rights='admin' and reviewer and not e.frozen and amux.promotion_installed()
    and not (e.protected and pol.revision=0) and (pol.mode<>'direct')=e.protected
    and not exists(select from amux.app_change_requests q where q.environment_id=eid
      and (q.state in ('pending','ready','running','incomplete') or exists(
        select from amux.app_change_executions x where x.request_id=q.id and x.ended_at is null)))
    and not exists(select from amux.app_environment_operations where environment_id=eid and finished_at is null)
    and (e.protected or amux.promotion_target_ready(aid,eid));
  policy:=jsonb_build_object('mode',pol.mode,'revision',pol.revision,
    'sourceEnvironmentIds',case when target_role='none' then allowed_sources else pol.sources end,'protected',e.protected);
  if p_action in ('list','remote') then
    if target_role='none' and cardinality(allowed_sources)=0 then
      raise exception 'not_found' using errcode='PT404'; end if;
    if p_action='remote' then
      -- Internal Forge verification only. No credential columns or runtime records.
      select jsonb_build_object('remoteUrl',f.remote_url,'authKind',f.auth_kind) into remote
        from amux.app_forge_repos f where f.app_id=aid and btrim(f.remote_url)<>'';
      if not found then raise exception 'remote_required' using errcode='PT409'; end if;
      return jsonb_build_object('appId',aid,'appEnvironmentId',eid,'remote',remote);
    end if;
    return jsonb_build_object('policy',policy,'viewerActorId',who,'canEditPolicy',editable,
      'canApprove',reviewer,'canExecute',pol.mode<>'approval_required' and publisher,
      'submitSourceEnvironmentIds',allowed_sources,
      'items',coalesce((select jsonb_agg(amux.change_request_json(q) order by q.created_at desc)
        from amux.app_change_requests q where q.environment_id=eid
          and (reviewer or (publisher and pol.mode<>'approval_required' and q.kind='promotion')
            or (q.actor_id=who and (target_role<>'none' or q.source_environment_id=any(allowed_sources))))),'[]'));
  end if;
  if p_action='detail' then
    select * into r from amux.app_change_requests where environment_id=eid and id=(p_payload->>'requestId')::uuid
      and (reviewer or (publisher and pol.mode<>'approval_required' and kind='promotion')
        or (actor_id=who and (target_role<>'none' or source_environment_id=any(allowed_sources))));
    if not found then raise exception 'not_found' using errcode='PT404'; end if;
    return amux.change_request_json(r);
  end if;
  -- Replay the recorded decision after a lost response or failed PR close.
  -- No second write, release mutation or fresh approval is permitted here.
  if p_action='decide' and response in ('reject','cancel') then
    select * into r from amux.app_change_requests where environment_id=eid and id=(p_payload->>'requestId')::uuid
      and decided_by=who and decision=response and reason is not distinct from (p_payload->>'reason')
      and state=case response when 'reject' then 'rejected' else 'cancelled' end;
    if found then return amux.change_request_json(r); end if;
  end if;
  if e.frozen or (e.protected and pol.revision=0) or (pol.mode<>'direct')<>e.protected
    or exists(select from amux.apps where id=aid and copy_deployment_pending)
    or coalesce((select frozen from amux.app_environment_cutovers where app_id=aid order by generation desc limit 1 for share),false)
    or exists(select from amux.app_lifecycle_operations where app_id=aid and status<>'succeeded')
    or exists(select from amux.app_environment_drains where app_id=aid)
    or exists(select from amux.app_environment_operations where environment_id=eid and finished_at is null)
    then raise exception 'environment_conflict' using errcode='PT409'; end if;

  if p_action='policy' then
    if rights<>'admin' or not reviewer then raise exception 'forbidden' using errcode='PT403'; end if;
    if not amux.promotion_installed() then raise exception 'promotion_not_installed' using errcode='PT409'; end if;
    if pol.revision is distinct from (p_payload->>'expectedRevision')::int
       or not editable or (candidate<>'direct' and not amux.promotion_target_ready(aid,eid)) then raise exception 'policy_conflict' using errcode='PT409'; end if;
    if candidate is null or candidate not in ('direct','promotion_only','approval_required')
       or p_payload ? 'approverIds'
       or jsonb_typeof(p_payload->'sourceEnvironmentIds') is distinct from 'array'
       then raise exception 'invalid_policy' using errcode='PT400'; end if;
    paths:=array(select distinct x::uuid from jsonb_array_elements_text(p_payload->'sourceEnvironmentIds') x order by 1);
    if (candidate<>'direct' and cardinality(paths)=0)
      or exists(select from unnest(paths) x where not exists(
        select from amux.app_environments where app_id=aid and id=x and id<>eid and lifecycle='active' and not frozen for share))
      then raise exception 'invalid_policy' using errcode='PT400'; end if;
    insert into amux.app_change_policies(app_id,environment_id,revision,mode,sources,changed_by,previous)
      values(aid,eid,pol.revision+1,candidate,paths,who,policy);
    update amux.app_environments set protected=candidate<>'direct',binding_revision=binding_revision+1 where id=eid;
    return jsonb_build_object('mode',candidate,'revision',pol.revision+1,
      'sourceEnvironmentIds',paths,'protected',candidate<>'direct');
  end if;

  if p_action='submit' then
    if k is null or k not in ('promotion','configuration','uninstall')
      or coalesce(length(btrim(body)),0) not between 1 and 65536
      or coalesce(length(btrim(idem)),0) not between 1 and 256
      or (p_payload-array['userId','appId','appEnvironmentId','kind','sourceEnvironmentId','releaseId',
          'markdown','idempotencyKey'])<>'{}'::jsonb
      or (k='promotion' and (src is null or rid is null or src=eid))
      or (k<>'promotion' and (src is not null or rid is not null))
      then raise exception 'invalid_submission' using errcode='PT400'; end if;
    if k='promotion' then
      if not (src=any(allowed_sources))
        then raise exception 'forbidden' using errcode='PT403'; end if;
    elsif target_role<>'admin' then raise exception 'forbidden' using errcode='PT403'; end if;
    select * into r from amux.app_change_requests where environment_id=eid and actor_id=who and idempotency_key=idem;
    if found then
      if (r.kind,r.markdown,r.snapshot->>'sourceEnvironmentId',case when k='promotion' then r.release_id end)
           is distinct from (k,body,src::text,rid) then raise exception 'idempotency_conflict' using errcode='PT409'; end if;
      return amux.change_request_json(r);
    end if;
    if pol.mode='approval_required' and not exists(
      select from amux.actors x join amux.apps a on a.team_id=x.team_id
        join lateral amux.change_member(aid,null,x.id) m on true
      where a.id=aid and x.id<>who and m.level<>'none' and amux.effective_environment_role(x.id,aid,eid)='admin') then raise exception 'no_eligible_approver' using errcode='PT409'; end if;
    if k='promotion' then
      perform amux.lock_environment_snapshots(array[aid],array[src]);
      select dep.* into d from amux.app_environments s join amux.app_environment_deployments dep
        on dep.environment_id=s.id and dep.verified_id=s.current_deployment_id
        where s.app_id=aid and s.id=src and s.lifecycle='active' and not s.frozen
          and dep.release_id=rid and dep.status='succeeded' and dep.verified_at is not null
          and not exists(select from amux.app_environment_operations where environment_id=src and finished_at is null)
        for share of dep;
      if not found then raise exception 'source_not_serving' using errcode='PT409'; end if;
    else
      select * into d from amux.app_environment_deployments where environment_id=eid
        and verified_id=e.current_deployment_id and status='succeeded' for share;
      if not found then raise exception 'target_not_serving' using errcode='PT409'; end if;
      rid:=d.release_id;
    end if;
    if rid is not null then
      select rel.manifest into release_manifest from amux.app_releases rel where rel.id=rid and rel.app_id=aid
        and rel.manifest#>>'{artifact,digest}'=d.artifact_digest and not exists(
          select from amux.app_release_reclaim_claims where release_id=rid) for share;
      if not found then raise exception 'release_unavailable' using errcode='PT409'; end if;
    end if;
    if k='promotion' and not exists(
      select from amux.app_environments s where s.app_id=aid and s.id=src
        and release_manifest#>>'{source,appId}'=aid::text and release_manifest#>>'{source,appEnvironmentId}'=src::text
        and release_manifest#>>'{source,branch}'=s.branch and release_manifest#>>'{source,bindingRevision}'=s.binding_revision::text
        and release_manifest#>>'{source,commitSha}'=d.git_sha
    ) then raise exception 'source_binding_changed' using errcode='PT409'; end if;
    snap:=jsonb_build_object('sourceBindingRevision',release_manifest#>>'{source,bindingRevision}','sourceEnvironmentId',src,'sourceDeploymentId',case when k='promotion' then d.id end,
      'sourceBranch',release_manifest#>>'{source,branch}','targetBranch',e.branch,'commitSha',release_manifest#>>'{source,commitSha}',
      'treeSha',release_manifest#>>'{source,treeSha}','repositoryId',release_manifest#>>'{source,repositoryId}',
      'targetCommitSha',(select t.manifest#>>'{source,commitSha}' from amux.app_environment_deployments td
        join amux.app_releases t on t.id=td.release_id and t.app_id=aid
        where td.environment_id=eid and td.verified_id=e.current_deployment_id and td.status='succeeded'
          and t.manifest#>>'{source,repositoryId}'=release_manifest#>>'{source,repositoryId}'
          and t.manifest#>>'{source,commitSha}'=td.git_sha and t.manifest#>>'{artifact,digest}'=td.artifact_digest),
      'buildInputDigest',release_manifest->'buildInputDigest','declarationDigest',release_manifest->'declarationDigest',
      'artifactDigest',d.artifact_digest,'migrationDigest',release_manifest->'migrationDigest','configRef',e.desired_config_ref,
      'targetDeploymentId',e.current_deployment_id,'bindingRevision',e.binding_revision::text,
      'generation',e.generation::text,'policyRevision',pol.revision,'mode',pol.mode,'action',k);
    insert into amux.app_change_requests(app_id,environment_id,source_environment_id,release_id,actor_id,
      idempotency_key,kind,state,markdown,snapshot,digest)
    values(aid,eid,src,rid,who,idem,k,case when pol.mode='approval_required' then 'pending' else 'ready' end,
      body,snap,encode(sha256(convert_to(jsonb_build_array(aid,eid,rid,who,snap,body)::text,'UTF8')),'hex'))
    returning * into r;
    if rid is not null then
      insert into amux.app_release_references(release_id,kind,reference_id) values(rid,'approval',r.id);
    end if;
    return amux.change_request_json(r);
  end if;

  select * into r from amux.app_change_requests where environment_id=eid and id=(p_payload->>'requestId')::uuid for update;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  if p_action in ('attach','pin') or response='approve' then
    -- A later source deployment is fine. An identity, permission or branch
    -- change invalidates approval even if the current branch name matches.
    if r.kind='promotion' and not exists(
      select from amux.app_environments s where s.id=r.source_environment_id and s.app_id=aid
        and s.lifecycle='active' and not s.frozen and s.branch=r.snapshot->>'sourceBranch'
        and s.binding_revision::text=r.snapshot->>'sourceBindingRevision'
        and amux.effective_environment_role(r.actor_id,aid,s.id) in ('write','admin') for share
    ) then raise exception 'source_binding_changed' using errcode='PT409'; end if;
    if (r.snapshot->>'bindingRevision',r.snapshot->>'generation',r.snapshot->>'targetDeploymentId',
        r.snapshot->>'configRef',r.snapshot->>'policyRevision') is distinct from
       (e.binding_revision::text,e.generation::text,e.current_deployment_id::text,e.desired_config_ref,pol.revision::text)
       then raise exception 'request_stale' using errcode='PT409'; end if;
  end if;
  if p_action in ('attach','pin') then
    if who<>r.actor_id or r.kind<>'promotion' or r.state not in ('ready','pending')
       or r.decision is not null or not (r.source_environment_id=any(allowed_sources))
       then raise exception 'forbidden' using errcode='PT403'; end if;
    if p_action='pin' then
      if sha is null or sha !~ '^[0-9a-f]{40}$' or (r.target_sha is not null and r.target_sha<>sha)
        then raise exception 'target_sha_conflict' using errcode='PT409'; end if;
      update amux.app_change_requests set target_sha=sha where id=r.id returning * into r;
    else
      if r.target_sha is null or (r.forge_proof is not null and proof is distinct from r.forge_proof)
        or (proof-array['prNumber','state','mergeSha']) is distinct from jsonb_build_object(
          'requestId',r.id,'repositoryId',r.snapshot->'repositoryId','sourceBranch',r.snapshot->'sourceBranch',
          'sourceSha',r.snapshot->'commitSha','targetBranch',e.branch,'targetSha',r.target_sha,
          'expectedTreeSha',r.snapshot->'treeSha')
        or not coalesce(proof->>'state' in ('open','contained') and proof->'mergeSha'='null'::jsonb
          and ((proof->>'state'='contained' and proof->'prNumber'='null'::jsonb)
            or (jsonb_typeof(proof->'prNumber')='number' and proof->>'prNumber' ~ '^[1-9][0-9]*$')),false)
        then raise exception 'forge_proof_conflict' using errcode='PT409'; end if;
      update amux.app_change_requests set forge_proof=proof where id=r.id returning * into r;
    end if;
    return amux.change_request_json(r);
  end if;

  if response is null or response not in ('approve','reject','cancel') then
    raise exception 'invalid_decision' using errcode='PT400'; end if;
  -- A failed Forge preparation must not strand an unreviewed direct
  -- promotion. Only a real execution requires recovery.
  if r.state<>'pending' and not (response='cancel' and r.state='ready' and r.decision is null
    and not exists(select from amux.app_change_executions where request_id=r.id and not identity_only))
    then raise exception 'already_decided' using errcode='PT409'; end if;
  if (response='cancel' and who<>r.actor_id) or (response<>'cancel' and (not reviewer or who=r.actor_id))
    then raise exception 'forbidden' using errcode='PT403'; end if;
  if response='approve' and r.kind='promotion' and r.forge_proof is null
    then raise exception 'review_not_ready' using errcode='PT409'; end if;
  ts:=clock_timestamp();
  if response='cancel' then
    update amux.app_change_executions set ended_at=ts,error_code='cancelled'
      where request_id=r.id and identity_only and ended_at is null;
  end if;
  update amux.app_change_requests set decision=response,decided_by=who,decided_at=ts,reason=p_payload->>'reason',
    state=case response when 'approve' then 'ready' when 'reject' then 'rejected' else 'cancelled' end,
    expires_at=case when response='approve' then ts+interval '168 hours' end
    where id=r.id returning * into r;
  if response<>'approve' then
    delete from amux.app_release_references where release_id=r.release_id and kind='approval' and reference_id=r.id;
  end if;
  return amux.change_request_json(r);
end $$;
revoke all on function amux.app_change_request(text,jsonb) from public,anon,authenticated;
grant execute on function amux.app_change_request(text,jsonb) to service_role;
