-- Only FC passes a verified auth.users id. Never resolve an agent to its owner.
create function amux.app_api_actor(tid uuid,uid uuid,kind text) returns uuid
language plpgsql set search_path=pg_catalog,amux as $$
declare actor uuid;
begin
 if kind='member' then
  select x.id into actor from amux.actors x join amux.members m on m.id=x.id
   where x.team_id=tid and x.user_id=uid and x.actor_type='member' and m.status='active' for share;
  -- An agent account must never be treated as a human, even in another team.
  if exists(select from amux.actors where user_id=uid and actor_type='agent') then return null; end if;
 elsif kind='agent' then
  select x.id into actor from amux.actors x join amux.agents g on g.id=x.id
   join amux.members m on m.id=g.owner_member_id join amux.actors owner on owner.id=m.id
   where x.team_id=tid and x.user_id=uid and x.actor_type='agent' and g.status='active'
    and owner.team_id=tid and m.status='active' for share;
 end if;
 return actor;
end $$;
revoke all on function amux.app_api_actor(uuid,uuid,text) from public,anon,authenticated,service_role;

-- All legacy route and enrollment writes use this same administrator fence.
alter function amux.app_api_stage_one_lock_admin(uuid,uuid) rename to app_api_lock_admin_witnesses;
revoke all on function amux.app_api_lock_admin_witnesses(uuid,uuid) from public,anon,authenticated,service_role;
create function amux.app_api_stage_one_lock_admin(p_app_id uuid,p_user_id uuid) returns void
language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
 if amux.app_api_actor((select team_id from amux.apps where id=p_app_id),p_user_id,'member') is null then
  raise exception using errcode='PT403',message='app_api_forbidden';
 end if;
 perform amux.app_api_lock_admin_witnesses(p_app_id,p_user_id);
end $$;
revoke all on function amux.app_api_stage_one_lock_admin(uuid,uuid) from public,anon,authenticated,service_role;

-- The static GET predates enrollment_lock. It exposes the complete caller set.
create or replace function amux.app_api_stage_one_list_routes(p_caller_user_id uuid,p_target_app_id uuid,p_environment_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
 perform amux.app_api_stage_one_lock_admin(p_target_app_id,p_caller_user_id);
 if not exists(select from amux.app_api_environments where id=p_environment_id) then
  raise exception using errcode='PT403',message='app_api_forbidden';
 end if;
 return coalesce((select jsonb_agg(amux.app_api_stage_one_view(id) order by method,path,id)
  from amux.app_api_stage_one_routes where target_app_id=p_target_app_id and environment_id=p_environment_id),'[]'::jsonb);
end $$;

-- Keep the Stage 2B publication/retirement transaction. Agent access stops
-- at the writer projection, including when its direct grant is admin.
create or replace function amux.app_api_catalog_provider(
 p_caller_user_id uuid,p_action text,p_team_id uuid,p_app_id uuid,p_input jsonb)
returns jsonb language plpgsql set search_path=pg_catalog,amux as $$
declare
 removed uuid; snapshot jsonb; confirmations jsonb:='{}';
 a amux.apps; d amux.app_api_documents; receipt amux.app_api_catalog_receipts;
 gateway uuid := (p_input->>'gatewayEnvironmentId')::uuid;
 access_level text; latest integer; published integer; result jsonb;
 idem text:=p_input->>'idempotencyKey'; fingerprint bytea;
begin
 -- Serialize edits and retries on the App, like the Stage 1 route writer.
 select * into a from amux.apps where id=p_app_id for update;
 if not found or (p_team_id is not null and a.team_id<>p_team_id) then
  raise exception using errcode='PT404',message='app_api_not_found';
 end if;
 perform 1 from amux.app_links l join amux.teams t on t.id=l.team_id
  where l.app_id=a.id and l.team_id=a.team_id and t.oid=a.org_id for share;
 if not found or not amux.app_api_registry_allowed(gateway,a.id,array[a.team_id]) then
  raise exception using errcode='PT404',message='app_api_not_found';
 end if;
 if amux.app_api_actor(a.team_id,p_caller_user_id,'member') is not null then
  perform 1 from amux.app_delegations where delegate_user_id=p_caller_user_id order by principal_user_id for share;
  perform 1 from amux.app_grants where app_id=a.id order by id for share;
  select level into access_level from amux.app_access_for_user(a.id,p_caller_user_id);
 elsif p_action in ('validate','draft','diff')
   and amux.app_api_actor(a.team_id,p_caller_user_id,'agent') is not null then
  perform 1 from amux.app_grants where app_id=a.id and principal_user_id=p_caller_user_id
   and level in ('admin','write') for share;
  if found or a.created_by_user_id=p_caller_user_id then access_level:='write'; end if;
 end if;
 if access_level is null or access_level not in ('admin','write') then
  raise exception using errcode='PT403',message='app_api_forbidden';
 end if;
 if p_action='publish' or (p_action='diff' and access_level='admin') then
  perform amux.app_api_stage_one_lock_admin(a.id,p_caller_user_id);
 end if;
 perform amux.app_api_operation_scope(gateway,a.id,a.team_id);
 select coalesce(max(version),0) into latest from amux.app_api_documents where app_id=a.id;
 select coalesce(max(version),0) into published from amux.app_api_document_publications where app_id=a.id;
 if p_action='validate' then return jsonb_build_object('version',latest); end if;
 if p_action in ('draft','publish') then
  if coalesce(length(btrim(idem)),0) not between 1 and 200
   or jsonb_typeof(p_input->'expectedVersion') is distinct from 'number'
   or coalesce(p_input->>'digest','') !~ '^[0-9a-f]{64}$' then
   raise exception using errcode='PT422',message='app_api_invalid_input';
  end if;
  fingerprint:=sha256(convert_to(p_input::text,'UTF8'));
  select * into receipt from amux.app_api_catalog_receipts where app_id=a.id and key=idem;
  if found and (receipt.action<>p_action or receipt.payload_hash<>fingerprint or receipt.actor_user_id<>p_caller_user_id) then
   raise exception using errcode='PT409',message='app_api_idempotency_conflict';
  end if;
  if receipt.key is null and p_input->'expectedVersion'<>to_jsonb(latest) then
   raise exception using errcode='PT409',message='app_api_version_conflict';
  end if;
 end if;
 if receipt.key is null and p_action='draft' then
  if jsonb_typeof(p_input->'operations') is distinct from 'array' then
   raise exception using errcode='PT422',message='app_api_invalid_input';
  end if;
  if jsonb_array_length(p_input->'operations') not between 1 and 200
   or exists(select from jsonb_array_elements(p_input->'operations') x group by x->>'method',x->>'path' having count(*)>1)
   or exists(select from jsonb_array_elements(p_input->'operations') x where x->>'operationId' is not null
     group by x->>'operationId' having count(*)>1) then
   raise exception using errcode='PT422',message='app_api_invalid_input';
  end if;
  if exists(select from jsonb_array_elements(p_input->'operations') x join amux.app_api_operations o
    on o.app_id=a.id and o.method=x->>'method' and o.path=x->>'path'
    where o.retiring_at is not null and o.retired_at is null) then
   raise exception using errcode='PT409',message='app_api_operation_inactive';
  end if;
  insert into amux.app_api_documents(app_id,team_id,version,base_version,digest,source_commit,deployment_id,author_user_id)
   values(a.id,a.team_id,latest+1,published,p_input->>'digest',p_input->>'sourceCommit',
    (p_input->>'deploymentId')::uuid,p_caller_user_id) returning * into d;
  insert into amux.app_api_operations(app_id,method,path)
   select a.id,x->>'method',x->>'path' from jsonb_array_elements(p_input->'operations') x
   on conflict(app_id,method,path) where retired_at is null do nothing;
  insert into amux.app_api_operation_versions(app_id,document_id,operation_id,spec,structure_hash,content_hash)
   select a.id,d.id,o.id,jsonb_build_object('operationId',x->'operationId','summary',x->'summary',
    'description',x->'description','tags',coalesce(x->'tags','[]'),'parameters',coalesce(x->'parameters','[]'),
    'requestBody',x->'requestBody','responses',x->'responses'),x->>'structureHash',x->>'contentHash'
   from jsonb_array_elements(p_input->'operations') x join amux.app_api_operations o
    on o.app_id=a.id and o.method=x->>'method' and o.path=x->>'path' and o.retired_at is null;
 else
  select * into d from amux.app_api_documents where app_id=a.id and team_id=a.team_id
   and id=coalesce(receipt.document_id,(p_input->>'documentId')::uuid);
  if not found then raise exception using errcode='PT404',message='app_api_not_found'; end if;
 end if;
 result:=jsonb_build_object('documentId',d.id,'digest',d.digest,'version',d.version,'baseVersion',d.base_version);
 if receipt.key is not null then return result; end if;
 if p_action='diff' then
  return result||jsonb_build_object('changes',amux.app_api_catalog_diff(d,gateway,access_level='admin'));
 end if;
 if d.deployment_id is not null and (a.deploy_attempt_id is distinct from d.deployment_id
  or a.fc_status is distinct from 'live' or a.deploy_token is not null or a.undeploy_operation is not null) then
  raise exception using errcode='PT409',message='app_api_deployment_stale';
 end if;
 if p_action='publish' then
  if d.version<>latest or d.base_version<>published or d.digest is distinct from p_input->>'digest' then
   raise exception using errcode='PT409',message='app_api_version_conflict';
  end if;
  if p_input->'confirmTeamVisibility' is distinct from 'true'::jsonb then
   raise exception using errcode='PT422',message='app_api_visibility_required';
  end if;
  if coalesce(btrim(p_input->>'compatibilityPolicy'),'')='' or coalesce(btrim(p_input->>'migrationNotes'),'')='' then
   raise exception using errcode='PT422',message='app_api_invalid_input';
  end if;
  -- A draft written before retirement cannot republish its old identity.
  if exists(select from amux.app_api_operation_versions v join amux.app_api_operations o on o.id=v.operation_id
   where v.document_id=d.id and o.retiring_at is not null) then
   raise exception using errcode='PT409',message='app_api_operation_inactive';
  end if;
  -- Shutdown and caller suspension may invalidate a route while holding
  -- only the gateway lock. Serialize preview comparison with both writers.
  perform 1 from amux.app_api_environments where id=gateway for update;
  for removed in
   select v.operation_id from amux.app_api_operation_versions v
   join amux.app_api_document_publications p on p.document_id=v.document_id
   join amux.app_api_operations o on o.id=v.operation_id
   where p.app_id=a.id and p.version=published and o.retiring_at is null
   except select operation_id from amux.app_api_operation_versions where document_id=d.id order by 1
  loop
   confirmations:=confirmations||jsonb_build_object(removed,amux.app_api_retirement_preview(d.id,removed,gateway));
   if confirmations->removed::text is distinct from p_input->'retirementPreviews'->removed::text then
    raise exception using errcode='PT409',message='app_api_removal_blocked';
   end if;
   snapshot:=amux.app_api_operation_view(removed,gateway);
   perform amux.app_api_operation_core(p_caller_user_id,'retire',a.id,jsonb_build_object(
    'operationId',removed,'gatewayEnvironmentId',gateway,'idempotencyKey',gen_random_uuid()::text,
    'expectedBindingVersion',snapshot->'bindingVersion','expectedRouteVersion',snapshot->'routeVersion'),'{}');
  end loop;
  if confirmations is distinct from coalesce(p_input->'retirementPreviews','{}') then
   raise exception using errcode='PT409',message='app_api_removal_blocked';
  end if;
  insert into amux.app_api_document_publications(app_id,document_id,version,publisher_user_id,compatibility_policy,migration_notes)
   values(a.id,d.id,d.version,p_caller_user_id,p_input->>'compatibilityPolicy',p_input->>'migrationNotes');
 end if;
 insert into amux.app_api_catalog_receipts(app_id,key,actor_user_id,action,payload_hash,document_id)
  values(a.id,idem,p_caller_user_id,p_action,fingerprint,d.id);
 return result;
end $$;

-- Only the newest publication of each currently linked App is discoverable.
-- A cursor carries no authority: bind it to a team and filters, then authorize
-- each request independently, even when resuming an old page.
create or replace function amux.app_api_catalog_discover(
 p_caller_user_id uuid,p_action text,p_team_id uuid,p_input jsonb)
returns jsonb language plpgsql set search_path=pg_catalog,amux as $$
declare
 page_size integer:=coalesce((p_input->>'limit')::integer,20);
 after_id uuid; filter_hash text; items jsonb; next_cursor text;
begin
 if amux.app_api_actor(p_team_id,p_caller_user_id,'member') is null
  and amux.app_api_actor(p_team_id,p_caller_user_id,'agent') is null then
  raise exception using errcode='PT403',message='app_api_forbidden';
 end if;
 if page_size not between 1 and 100 then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 filter_hash:=encode(sha256(convert_to(jsonb_build_array(p_team_id,p_input-'cursor'-'limit')::text,'UTF8')),'hex');
 if p_input->>'cursor' is not null then
  if p_input->>'cursor' !~ ('^'||filter_hash||'[0-9a-f]{32}$') then
   raise exception using errcode='PT422',message='app_api_invalid_cursor';
  end if;
  after_id:=right(p_input->>'cursor',32)::uuid;
 end if;

 with matches as (
  select o.id,jsonb_build_object('id',o.id,'appId',a.id,'appName',a.name,
   'method',o.method,'path',o.path,'version',d.version,
   'deploymentState',case when d.deployment_id is null then 'unknown'
    when d.deployment_id=a.deploy_attempt_id and a.fc_status='live'
     and a.deploy_token is null and a.undeploy_operation is null then 'current' else 'stale' end)
   || case when p_action='detail' then v.spec else v.spec-'description'-'parameters'-'requestBody'-'responses' end as item
  from amux.apps a join amux.teams t on t.id=a.team_id and t.oid=a.org_id
  join lateral (
   select p.document_id from amux.app_api_document_publications p
    where p.app_id=a.id order by p.version desc limit 1
  ) pub on true
  join amux.app_api_documents d on d.id=pub.document_id and d.team_id=t.id
  join amux.app_api_operation_versions v on v.document_id=d.id
  join amux.app_api_operations o on o.id=v.operation_id and o.retired_at is null and o.retiring_at is null
  where a.team_id=p_team_id and exists(select from amux.app_links l where l.team_id=t.id and l.app_id=a.id)
   and (after_id is null or o.id>after_id)
   and (p_action='list' or o.id=(p_input->>'operationId')::uuid)
   and (p_input->>'appId' is null or a.id=(p_input->>'appId')::uuid)
   and (p_input->>'method' is null or o.method=p_input->>'method')
   and (p_input->>'path' is null or strpos(o.path,p_input->>'path')>0)
   and (p_input->>'q' is null or strpos(lower(concat_ws(' ',a.name,o.method,o.path,v.spec->>'operationId',
     v.spec->>'summary',v.spec->>'description',v.spec->>'tags')),lower(p_input->>'q'))>0)
  order by o.id limit page_size+1
 )
 select coalesce(jsonb_agg(item order by id),'[]'::jsonb) into items from matches;
 if p_action='detail' then
  if jsonb_array_length(items)=0 then raise exception using errcode='PT404',message='app_api_not_found'; end if;
  return items->0;
 end if;
 if jsonb_array_length(items)>page_size then
  items:=items-page_size;
  next_cursor:=filter_hash||replace(items->-1->>'id','-','');
 end if;
 return jsonb_build_object('items',items,'nextCursor',next_cursor);
end $$;

-- No live FK on receipts. Deletion or re-creation cannot free an idempotency
-- key. Approval always requires the original actors, App and current access.
create table amux.app_api_confirmations (
 id uuid primary key default gen_random_uuid(),
 team_id uuid not null, environment_id uuid not null, app_id uuid not null,
 agent_user_id uuid not null, agent_actor_id uuid not null,
 reviewer_user_id uuid not null, reviewer_actor_id uuid not null,
 action text not null check(action in ('publish','grant','bind','revoke','retire','withdraw','create','decision','cancel')),
 key text not null, payload_hash bytea not null, input jsonb not null, preview jsonb not null, digest text not null,
 created_at timestamptz not null default clock_timestamp(), expires_at timestamptz not null,
 status text not null default 'pending' check(status in ('pending','approved','rejected')),
 decision_key text, unique(team_id,reviewer_user_id,decision_key),
 decided_at timestamptz, check((status='pending')=(decided_at is null)),
 check(agent_user_id<>reviewer_user_id), unique(team_id,agent_user_id,key)
);
create index app_api_confirmation_queue on amux.app_api_confirmations(team_id,environment_id,reviewer_user_id,expires_at)
 where status='pending';
alter table amux.app_api_confirmations enable row level security;
revoke all on amux.app_api_confirmations from public,anon,authenticated,service_role;

create function amux.app_api_confirmation_view(c amux.app_api_confirmations,detail boolean)
returns jsonb language sql volatile set search_path=pg_catalog,amux as $$
 select jsonb_build_object('id',c.id,'teamId',c.team_id,'appId',c.app_id,'action',c.action,
  'status',case when c.status='pending' and c.expires_at<=clock_timestamp() then 'expired' else c.status end,
  'expiresAt',c.expires_at)
 || case when detail then jsonb_build_object('gatewayEnvironmentId',c.environment_id,
   'agentUserId',c.agent_user_id,'reviewerUserId',c.reviewer_user_id,'input',c.input,'preview',c.preview,'digest',c.digest)
  else '{}'::jsonb end;
$$;

-- Freeze the reviewer's projection, never returned to the agent. Resolve just
-- the missing concurrency tokens. An explicit stale token must never be replaced.
create function amux.app_api_confirmation_snapshot(c amux.app_api_confirmations)
returns jsonb language plpgsql set search_path=pg_catalog,amux as $$
declare
 target uuid:=c.app_id; caller uuid; ops uuid[]; gateway uuid:=c.environment_id;
 req amux.app_api_requests; doc amux.app_api_documents; pub amux.app_api_document_publications;
 changes jsonb; request_view jsonb; routes jsonb:='[]'; tokens jsonb:='{}'; deployments jsonb;
 document_operations jsonb; own_state text; own_role text;
 provider boolean:=c.action not in ('withdraw','create','cancel');
begin
 if c.action in ('decision','cancel') then
  select * into req from amux.app_api_requests where id=(c.input->>'requestId')::uuid and team_id=c.team_id
   and environment_id=gateway and (case when provider then target_app_id else caller_app_id end)=c.app_id;
  if not found then raise exception using errcode='PT404',message='app_api_not_found'; end if;
  target:=req.target_app_id; caller:=req.caller_app_id;
  ops:=array(select operation_id from amux.app_api_request_items where request_id=req.id);
 elsif c.action='create' then
  target:=(c.input->>'targetAppId')::uuid; caller:=c.app_id;
  ops:=array(select distinct x::uuid from jsonb_array_elements_text(c.input->'operationIds') x);
 elsif c.action<>'publish' then
  ops:=array[(c.input->>'operationId')::uuid];
  if c.action='withdraw' then
   caller:=c.app_id;
   select app_id into target from amux.app_api_operations where id=ops[1];
  elsif c.action in ('grant','revoke') then
   caller:=(c.input->>'callerAppId')::uuid;
  end if;
 end if;
 if target is null or (c.action in ('create','grant','revoke') and caller is null) or (c.action='create' and caller=target) then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 -- Preserve the App -> gateway order of the lifecycle writer, including
 -- prospective existing callers of a full-set grant.
 perform 1 from amux.apps where team_id=c.team_id and (id in (target,caller)
  or (c.action in ('grant','decision') and id in (
   select rc.caller_app_id from amux.app_api_stage_one_routes r
    join amux.app_api_stage_one_route_callers rc on rc.route_id=r.id
    join amux.app_api_operations o on o.app_id=r.target_app_id and o.method=r.method and o.path=r.path
   where o.id=any(ops) and r.target_app_id=target and r.environment_id=gateway)))
  order by id for update;
 -- Match operation_core: only an exact persisted binding permits subtraction
 -- on a shared provider. Another caller gateway cannot prevent withdrawal.
 if c.action in ('withdraw','revoke') and exists(
   select from amux.app_api_operation_routes b
    join amux.app_api_stage_one_routes r on r.id=b.route_id and r.environment_id=b.environment_id
    join amux.app_api_operations o on o.id=b.operation_id and o.app_id=r.target_app_id
    where o.id=ops[1] and b.environment_id=gateway and r.target_app_id=target
     and r.team_id=c.team_id and r.method=o.method and r.path=o.path
 ) then
  perform 1 from amux.app_links where app_id=target and team_id=c.team_id for share;
  if not found or not amux.app_api_registry_allowed(gateway,target,array[c.team_id]) then
   raise exception using errcode='PT404',message='app_api_not_found';
  end if;
 else
  perform amux.app_api_operation_scope(gateway,target,c.team_id);
 end if;
 if c.action in ('withdraw','revoke') then
  perform 1 from amux.app_links where app_id=caller and team_id=c.team_id for share;
  if not found or not amux.app_api_registry_allowed(gateway,caller,array[c.team_id]) then
   raise exception using errcode='PT404',message='app_api_not_found';
  end if;
 elsif caller is not null then
  perform amux.app_api_operation_scope(gateway,caller,c.team_id);
 end if;
 perform amux.app_api_stage_one_lock_admin(c.app_id,c.reviewer_user_id);
 perform 1 from amux.app_api_environments where id=gateway for update;
 own_role:=case when provider then 'provider' else 'caller' end;
 select state into own_state from amux.app_api_enrollments where environment_id=gateway
  and team_id=c.team_id and app_id=c.app_id and role=own_role for share;
 select jsonb_object_agg(id,jsonb_build_array(deploy_attempt_id,deployed_revision,fc_status)) into deployments from amux.apps where id in (target,caller);
 select * into pub from amux.app_api_document_publications where app_id=target order by version desc limit 1;
 if c.action='publish' then
  select * into doc from amux.app_api_documents where app_id=target and team_id=c.team_id
   and id=(c.input->>'documentId')::uuid;
  if not found then raise exception using errcode='PT404',message='app_api_not_found'; end if;
  changes:=amux.app_api_catalog_diff(doc,gateway,true);
  -- The public catalog detail projection only. Never include the source file,
  -- author, deployment identifiers, private endpoints or ACL metadata here.
  select jsonb_agg(jsonb_build_object('id',o.id,'appId',a.id,'appName',a.name,
   'method',o.method,'path',o.path,'version',doc.version,
   'deploymentState',case when doc.deployment_id is null then 'unknown'
    when doc.deployment_id=a.deploy_attempt_id and a.fc_status='live'
     and a.deploy_token is null and a.undeploy_operation is null then 'current' else 'stale' end)
   ||v.spec order by o.path,o.method) into document_operations
  from amux.app_api_operation_versions v join amux.app_api_operations o on o.id=v.operation_id
   join amux.apps a on a.id=o.app_id where v.document_id=doc.id and a.id=target;
  tokens:=jsonb_build_object('expectedVersion',doc.version,'digest',doc.digest,'retirementPreviews',
    coalesce((select jsonb_object_agg(x->>'id',x->'retirementPreview') from jsonb_array_elements(changes) x
      where x ? 'retirementPreview'),'{}'));
 else
  if req.id is not null then
   select * into req from amux.app_api_requests where id=req.id for update;
   if not found or req.status<>'pending' then raise exception using errcode='PT409',message='app_api_version_conflict'; end if;
   request_view:=amux.app_api_request_view(req,provider);
   tokens:=jsonb_build_object('expectedVersion',req.version);
   if provider then
    tokens:=tokens||jsonb_build_object('callerAppId',caller,'previewToken',request_view->'previewToken');
   end if;
  end if;
  select jsonb_agg(jsonb_build_object('operationId',o.id,'method',o.method,'path',o.path)
    ||case when provider then v else (v-array['bound','callerAppIds','enabled','routeId'])
      ||jsonb_build_object('granted',(v->>'enabled')::boolean and (v->'callerAppIds') ? caller::text) end
    order by o.id) into routes
   from amux.app_api_operations o
   cross join lateral amux.app_api_operation_view(o.id,gateway) v
   where o.id=any(ops) and o.app_id=target and (req.id is not null or exists(
    select from amux.app_api_operation_versions ov where ov.document_id=pub.document_id and ov.operation_id=o.id));
  if routes is null or jsonb_array_length(routes)<>cardinality(ops) then
   raise exception using errcode='PT404',message='app_api_not_found';
  end if;
  if c.action not in ('create','decision','cancel') then
   tokens:=jsonb_build_object('expectedBindingVersion',routes#>'{0,bindingVersion}',
    'expectedRouteVersion',routes#>'{0,routeVersion}');
  end if;
 end if;
 if exists(select from jsonb_each(tokens) t where c.input ? t.key and c.input->t.key is distinct from t.value) then
  raise exception using errcode='PT409',message='app_api_version_conflict';
 end if;
 return jsonb_build_object('input',c.input||tokens,'preview',jsonb_build_object(
   'targetAppId',target,'callerAppId',caller,'publishedVersion',coalesce(pub.version,0),
   'deployment',jsonb_build_object('appId',c.app_id,'role',own_role,'state',coalesce(own_state,'not_enrolled'),
    'requiresDeployment',case own_state when 'waiting_deploy' then true when 'ready' then false end),
   'deploymentDigest',encode(sha256(convert_to(deployments::text,'UTF8')),'hex'),'operations',routes)
   ||case when changes is not null then jsonb_build_object('changes',changes,'documentOperations',document_operations) else '{}'::jsonb end
   ||case when request_view is not null then jsonb_build_object('request',request_view) else '{}'::jsonb end);
end $$;
revoke all on function amux.app_api_confirmation_view(amux.app_api_confirmations,boolean),
 amux.app_api_confirmation_snapshot(amux.app_api_confirmations) from public,anon,authenticated,service_role;

create function amux.app_api_confirmation_digest(c amux.app_api_confirmations)
returns text language sql stable set search_path=pg_catalog,amux as $$
 select encode(sha256(convert_to(jsonb_build_array(c.id,c.team_id,c.environment_id,c.app_id,c.agent_user_id,
   c.agent_actor_id,c.reviewer_user_id,c.reviewer_actor_id,c.action,c.key,encode(c.payload_hash,'hex'),c.input,c.preview,
   extract(epoch from c.expires_at))::text,'UTF8')),'hex');
$$;
revoke all on function amux.app_api_confirmation_digest(amux.app_api_confirmations) from public,anon,authenticated,service_role;

create function amux.app_api_confirmations(p_caller_user_id uuid,p_action text,p_team_id uuid,p_input jsonb,p_ciphertexts jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux set timezone='UTC' as $$
declare
 c amux.app_api_confirmations; actor uuid; gateway uuid:=(p_input->>'gatewayEnvironmentId')::uuid;
 idem text:=p_input->>'idempotencyKey'; fingerprint bytea; snap jsonb; queue jsonb; outcome text; required text[];
begin
 if p_action is null or p_action not in ('propose','status','list','get','approve','reject')
  or jsonb_typeof(p_input) is distinct from 'object' or gateway is null then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 if p_action in ('propose','status') then
  actor:=amux.app_api_actor(p_team_id,p_caller_user_id,'agent');
  if actor is null then raise exception using errcode='PT403',message='app_api_forbidden'; end if;
  if p_action='status' then
   select * into c from amux.app_api_confirmations where team_id=p_team_id and environment_id=gateway
    and agent_user_id=p_caller_user_id and agent_actor_id=actor
    and (case when p_input ? 'id' then id=(p_input->>'id')::uuid else key=idem end);
   if not found then raise exception using errcode='PT404',message='app_api_not_found'; end if;
   return amux.app_api_confirmation_view(c,false);
  end if;
  if coalesce(length(btrim(idem)),0) not between 1 and 200 or jsonb_typeof(p_input->'input') is distinct from 'object'
    or coalesce(p_input->>'action','') not in ('publish','grant','bind','revoke','retire','withdraw','create','decision','cancel')
    or p_input-array['appId','reviewerUserId','action','input','gatewayEnvironmentId','idempotencyKey']<>'{}' then
   raise exception using errcode='PT422',message='app_api_invalid_input';
  end if;
  -- Reject guesses before any resource lookup. Only the server may supply
  -- concurrency tokens or resolve a request's actual caller.
  required:=case
   when p_input->>'action'='publish' then array['documentId','compatibilityPolicy','migrationNotes','confirmTeamVisibility']
   when p_input->>'action'='create' then array['targetAppId','operationIds','purpose']
   when p_input->>'action'='decision' then array['requestId','approvedOperationIds']
   when p_input->>'action'='cancel' then array['requestId']
   when p_input->>'action' in ('grant','revoke') then array['operationId','callerAppId']
   else array['operationId'] end;
  if not ((p_input->'input') ?& required) or (p_input->'input')-required<>'{}' then
   raise exception using errcode='PT422',message='app_api_invalid_input';
  end if;
  fingerprint:=sha256(convert_to(p_input::text,'UTF8'));
  perform pg_advisory_xact_lock(hashtextextended(actor::text||idem,0));
  select * into c from amux.app_api_confirmations where team_id=p_team_id and agent_user_id=p_caller_user_id and key=idem;
  if found then
   if c.payload_hash<>fingerprint or c.agent_actor_id<>actor then
    raise exception using errcode='PT409',message='app_api_idempotency_conflict';
   end if;
   return amux.app_api_confirmation_view(c,false);
  end if;
  c.id:=gen_random_uuid(); c.team_id:=p_team_id; c.app_id:=(p_input->>'appId')::uuid; c.environment_id:=gateway;
  c.agent_user_id:=p_caller_user_id; c.agent_actor_id:=actor; c.action:=p_input->>'action';
  c.reviewer_user_id:=(p_input->>'reviewerUserId')::uuid;
  c.reviewer_actor_id:=amux.app_api_actor(p_team_id,c.reviewer_user_id,'member');
  if c.reviewer_actor_id is null then raise exception using errcode='PT403',message='app_api_forbidden'; end if;
  -- Separate namespace from direct human writes, and never persist ciphertexts.
  c.input:=(p_input->'input')||jsonb_build_object('gatewayEnvironmentId',gateway,'idempotencyKey','confirmation-'||c.id);
  snap:=amux.app_api_confirmation_snapshot(c);
  c.expires_at:=clock_timestamp()+interval '10 minutes';
  c.key:=idem; c.payload_hash:=fingerprint; c.input:=snap->'input'; c.preview:=snap->'preview';
  c.digest:=amux.app_api_confirmation_digest(c);
  insert into amux.app_api_confirmations(id,team_id,environment_id,app_id,agent_user_id,agent_actor_id,
   reviewer_user_id,reviewer_actor_id,action,key,payload_hash,input,preview,digest,expires_at)
  values(c.id,c.team_id,gateway,c.app_id,c.agent_user_id,c.agent_actor_id,c.reviewer_user_id,c.reviewer_actor_id,
   c.action,idem,fingerprint,snap->'input',snap->'preview',c.digest,c.expires_at) returning * into c;
  return amux.app_api_confirmation_view(c,false);
 end if;

 actor:=amux.app_api_actor(p_team_id,p_caller_user_id,'member');
 if actor is null then raise exception using errcode='PT403',message='app_api_forbidden'; end if;
 if p_action='list' then
  select coalesce(jsonb_agg(amux.app_api_confirmation_view(q,true) order by q.expires_at,q.id),'[]') into queue
   from amux.app_api_confirmations q
   where q.team_id=p_team_id and q.environment_id=gateway and q.reviewer_user_id=p_caller_user_id
    and q.reviewer_actor_id=actor and q.status='pending' and q.expires_at>clock_timestamp()
    and exists(select from amux.apps a where a.id=q.app_id and a.team_id=p_team_id)
    and (select level from amux.app_access_for_user(q.app_id,p_caller_user_id))='admin';
  return jsonb_build_object('items',queue);
 end if;
 select * into c from amux.app_api_confirmations where id=(p_input->>'id')::uuid and team_id=p_team_id
  and environment_id=gateway and reviewer_user_id=p_caller_user_id and reviewer_actor_id=actor for update;
 if not found then raise exception using errcode='PT404',message='app_api_not_found'; end if;
 if p_action='get' or c.status<>'pending' or p_action='reject' then
  perform 1 from amux.apps where id=c.app_id and team_id=p_team_id for share;
  if not found then raise exception using errcode='PT404',message='app_api_not_found'; end if;
  perform amux.app_api_stage_one_lock_admin(c.app_id,p_caller_user_id);
 end if;
 if p_action='get' then return amux.app_api_confirmation_view(c,true); end if;
 outcome:=case when p_action='approve' then 'approved' else 'rejected' end;
 if c.digest is distinct from p_input->>'digest' or c.digest is distinct from amux.app_api_confirmation_digest(c)
  or p_input-array['id','digest','gatewayEnvironmentId','idempotencyKey']<>'{}' then
  raise exception using errcode='PT409',message='app_api_version_conflict';
 end if;
 if idem is not null then
  perform pg_advisory_xact_lock(hashtextextended(actor::text||idem,0));
  if exists(select from amux.app_api_confirmations where team_id=p_team_id and reviewer_user_id=p_caller_user_id
    and decision_key=idem and id<>c.id) then
   raise exception using errcode='PT409',message='app_api_idempotency_conflict';
  end if;
 end if;
 if c.status=outcome then return amux.app_api_confirmation_view(c,true); end if;
 if c.status<>'pending' or c.expires_at<=clock_timestamp() then
  raise exception using errcode='PT409',message='app_api_version_conflict';
 end if;
 if p_action='approve' then
  if amux.app_api_actor(c.team_id,c.agent_user_id,'agent') is distinct from c.agent_actor_id then
   raise exception using errcode='PT403',message='app_api_forbidden';
  end if;
  snap:=amux.app_api_confirmation_snapshot(c);
  if snap is distinct from jsonb_build_object('input',c.input,'preview',c.preview) then
   raise exception using errcode='PT409',message='app_api_version_conflict';
  end if;
  -- Only now, as the verified reviewer, run the original fenced transaction.
  if c.action='publish' then
   perform amux.app_api_catalog(p_caller_user_id,c.action,c.team_id,c.app_id,c.input);
  elsif c.action in ('create','decision','cancel') then
   perform amux.app_api_requests(p_caller_user_id,c.action,c.app_id,c.input,p_ciphertexts);
  else
   perform amux.app_api_operation(p_caller_user_id,c.action,c.app_id,c.input,p_ciphertexts);
  end if;
 end if;
 -- A lock wait inside a nested RPC can cross expiry. Roll back its effects too.
 if c.expires_at<=clock_timestamp() then raise exception using errcode='PT409',message='app_api_version_conflict'; end if;
 update amux.app_api_confirmations set status=outcome,decision_key=idem,decided_at=clock_timestamp() where id=c.id returning * into c;
 return amux.app_api_confirmation_view(c,true);
exception when invalid_text_representation or numeric_value_out_of_range or invalid_parameter_value then
 raise exception using errcode='PT422',message='app_api_invalid_input';
end $$;
revoke all on function amux.app_api_confirmations(uuid,text,uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function amux.app_api_confirmations(uuid,text,uuid,jsonb,jsonb) to service_role;
