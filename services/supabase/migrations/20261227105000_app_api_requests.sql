-- Single application environment until A1. environment_id always denotes the gateway.
create table amux.app_api_requests (
 id uuid primary key default gen_random_uuid(),
 team_id uuid not null, environment_id uuid not null references amux.app_api_environments(id),
 caller_app_id uuid not null references amux.apps(id) on delete cascade,
 target_app_id uuid not null references amux.apps(id) on delete cascade,
 requester_user_id uuid not null, purpose text not null check(length(btrim(purpose)) between 1 and 1000),
 document_id uuid not null, document_version integer not null,
 created_at timestamptz not null default clock_timestamp(),
 version integer not null default 1,
 status text not null default 'pending' check(status in ('pending','cancelled','approved','partial','rejected')),
 check(caller_app_id<>target_app_id),
 foreign key(target_app_id,document_id) references amux.app_api_documents(app_id,id) on delete cascade
);
create index app_api_requests_outgoing on amux.app_api_requests(caller_app_id,environment_id,created_at desc,id desc);
create index app_api_requests_incoming on amux.app_api_requests(target_app_id,environment_id,created_at desc,id desc);
-- Immutable snapshot points to the exact append-only contract. Only status is updated.
create table amux.app_api_request_items (
 request_id uuid not null references amux.app_api_requests(id) on delete cascade,
 operation_id uuid not null, document_id uuid not null,
 method text not null, path text not null,
 status text not null default 'pending' check(status in ('pending','cancelled','approved','rejected')),
 primary key(request_id,operation_id),
 foreign key(document_id,operation_id) references amux.app_api_operation_versions(document_id,operation_id) on delete cascade
);
-- Keep evidence even if an App is later deleted. Never store the FC ciphertext map.
create table amux.app_api_request_audit (
 app_id uuid not null, action text not null check(action in ('create','cancel','decision')),
 key text not null, payload_hash bytea not null, request_id uuid not null, version integer not null,
 team_id uuid not null, environment_id uuid not null, caller_app_id uuid not null, target_app_id uuid not null,
 requester_user_id uuid not null, actor_user_id uuid not null, purpose text not null,
 before_state jsonb not null, after_state jsonb not null, generation bigint not null,
 created_at timestamptz not null default clock_timestamp(),
 primary key(app_id,action,key), unique(request_id,version)
);
alter table amux.app_api_requests enable row level security;
alter table amux.app_api_request_items enable row level security;
alter table amux.app_api_request_audit enable row level security;
revoke all on amux.app_api_requests,amux.app_api_request_items,amux.app_api_request_audit
 from public,anon,authenticated,service_role;

-- Capture the entire decision context, including unchanged or rejected items.
-- The latest publication is deliberately distinct from the original contract.
create function amux.app_api_request_state(r amux.app_api_requests)
returns jsonb language sql stable set search_path=pg_catalog,amux as $$
 select jsonb_build_object('requestId',r.id,'version',r.version,'status',r.status,
  'documentId',r.document_id,'publishedVersion',(select max(version) from amux.app_api_document_publications where app_id=r.target_app_id),
  'operations',jsonb_object_agg(i.operation_id,amux.app_api_operation_view(i.operation_id,r.environment_id)
    || jsonb_build_object('decision',i.status)))
 from amux.app_api_request_items i where i.request_id=r.id;
$$;

create function amux.app_api_request_view(r amux.app_api_requests,inbox boolean)
returns jsonb language sql stable set search_path=pg_catalog,amux as $$
 select jsonb_build_object('id',r.id,'callerAppId',r.caller_app_id,'targetAppId',r.target_app_id,
  'purpose',r.purpose,'createdAt',r.created_at,'status',r.status,'version',r.version,
  'items',jsonb_agg(jsonb_build_object('operationId',i.operation_id,'method',i.method,'path',i.path,
    'documentVersion',r.document_version,'status',i.status) ||
    case when inbox and r.status='pending' then jsonb_build_object('unavailable',o.retiring_at is not null or o.retired_at is not null)
    else '{}'::jsonb end order by i.path,i.method))
  || case when inbox and r.status='pending'
     then jsonb_build_object('previewToken',encode(sha256(convert_to(amux.app_api_request_state(r)::text,'UTF8')),'hex'))
     else '{}'::jsonb end
 from amux.app_api_request_items i join amux.app_api_operations o on o.id=i.operation_id where i.request_id=r.id;
$$;

create function amux.app_api_requests(p_caller_user_id uuid,p_action text,p_app_id uuid,p_input jsonb,p_ciphertexts jsonb default '{}')
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
declare
 gateway uuid:=(p_input->>'gatewayEnvironmentId')::uuid; tid uuid;
 rid uuid:=(p_input->>'requestId')::uuid; target uuid; caller uuid;
 r amux.app_api_requests; receipt amux.app_api_request_audit; publication amux.app_api_document_publications;
 key_input text:=p_input->>'idempotencyKey'; fingerprint bytea:=sha256(convert_to(p_input::text,'UTF8'));
 ids uuid[]; raw_ids jsonb; op uuid; locked uuid[]; route jsonb; n integer;
 page_limit integer:=20; anchor uuid; anchor_time timestamptz; page jsonb;
 previous jsonb:='{}'; subsequent jsonb; final_status text;
begin
 if p_action is null or p_action not in ('create','list','inbox','decision','cancel')
  or jsonb_typeof(p_input) is distinct from 'object' or gateway is null then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 if p_caller_user_id is null then raise exception using errcode='PT403',message='app_api_forbidden'; end if;

 -- Discover the complete App lock set before locking the provider. A changed
 -- route while waiting will fail the preview check before any grant is made.
 if p_action='create' then
  caller:=p_app_id; target:=(p_input->>'targetAppId')::uuid;
 elsif p_action in ('decision','cancel') then
  select caller_app_id,target_app_id into caller,target from amux.app_api_requests
   where id=rid and environment_id=gateway
    and (case when p_action='decision' then target_app_id else caller_app_id end)=p_app_id;
 end if;
 locked:=array[p_app_id,caller,target];
 if p_action='decision' then
  locked:=locked||array(select distinct c.caller_app_id from amux.app_api_stage_one_route_callers c
   join amux.app_api_stage_one_routes s on s.id=c.route_id
   join amux.app_api_request_items i on i.method=s.method and i.path=s.path
   where i.request_id=rid and s.target_app_id=target and s.environment_id=gateway);
 end if;
 if p_action in ('list','inbox') then
  select team_id into tid from amux.apps where id=p_app_id for share;
 else
  perform 1 from amux.apps where id=any(locked) order by id for update;
  select team_id into tid from amux.apps where id=p_app_id;
 end if;
 perform amux.app_api_operation_scope(gateway,p_app_id,tid);
 perform amux.app_api_stage_one_lock_admin(p_app_id,p_caller_user_id);
 perform 1 from amux.actors x join amux.members m on m.id=x.id
  where x.team_id=tid and x.user_id=p_caller_user_id and x.actor_type='member' and m.status='active' for share;
 if not found then raise exception using errcode='PT403',message='app_api_forbidden'; end if;
 if p_action in ('list','inbox') then
  if p_input ? 'limit' then
   if jsonb_typeof(p_input->'limit')<>'number' or (p_input->>'limit') !~ '^([1-9]|[1-4][0-9]|50)$' then
    raise exception using errcode='PT422',message='app_api_invalid_input';
   end if;
   page_limit:=(p_input->>'limit')::integer;
  end if;
  anchor:=(p_input->>'cursor')::uuid;
  if anchor is not null then
   select q.created_at into anchor_time from amux.app_api_requests q
    where q.id=anchor and q.team_id=tid and q.environment_id=gateway
     and (case when p_action='inbox' then q.target_app_id else q.caller_app_id end)=p_app_id
     and amux.app_api_registry_allowed(gateway,q.caller_app_id,array[tid])
     and amux.app_api_registry_allowed(gateway,q.target_app_id,array[tid]);
   if not found then raise exception using errcode='PT404',message='app_api_not_found'; end if;
  end if;
  -- Plan each page for its specific direction and cursor to keep the ordered
  -- index usable. Compute permission previews only for returned rows.
  execute $page$
   with batch as materialized (
    select q as request, row_number() over (order by q.created_at desc,q.id desc) as pos
    from amux.app_api_requests q where q.team_id=$1 and q.environment_id=$2
     and (case when $3 then q.target_app_id else q.caller_app_id end)=$4
     and ($5 is null or q.id=$5)
     and ($6 is null or (q.created_at,q.id)<($7,$6))
     and amux.app_api_registry_allowed($2,q.caller_app_id,array[$1])
     and amux.app_api_registry_allowed($2,q.target_app_id,array[$1])
    order by q.created_at desc,q.id desc limit $8+1
   )
   select jsonb_build_object(
    'items',coalesce(jsonb_agg(amux.app_api_request_view(request,$3) order by pos) filter(where pos<=$8),'[]'),
    'nextCursor',case when count(*)>$8 then (select (request).id from batch where pos=$8) end)
   from batch
  $page$ into page using tid,gateway,p_action='inbox',p_app_id,rid,anchor,anchor_time,page_limit;
  return page;
 end if;
 if caller is null or target is null then raise exception using errcode='PT404',message='app_api_not_found'; end if;
 if caller=target or coalesce(length(btrim(key_input)),0) not between 1 and 200 then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 perform amux.app_api_operation_scope(gateway,case when p_action='decision' then caller else target end,tid);
 select * into receipt from amux.app_api_request_audit where app_id=p_app_id and action=p_action and key=key_input;
 if found then
  if receipt.payload_hash<>fingerprint or receipt.actor_user_id<>p_caller_user_id or receipt.team_id<>tid then
   raise exception using errcode='PT409',message='app_api_idempotency_conflict';
  end if;
  rid:=receipt.request_id;
 end if;
 if p_action<>'create' or receipt.key is not null then
  select * into r from amux.app_api_requests where id=rid and team_id=tid and environment_id=gateway
   and caller_app_id=caller and target_app_id=target for update;
  if not found then raise exception using errcode='PT404',message='app_api_not_found'; end if;
  if receipt.key is not null then return amux.app_api_request_view(r,false); end if;
  if r.status<>'pending' or p_input->'expectedVersion' is distinct from to_jsonb(r.version) then
   raise exception using errcode='PT409',message='app_api_version_conflict';
  end if;
  previous:=amux.app_api_request_state(r);
 end if;
 if p_action in ('create','decision') then
  raw_ids:=p_input->(case when p_action='create' then 'operationIds' else 'approvedOperationIds' end);
  if jsonb_typeof(raw_ids) is distinct from 'array' then raise exception using errcode='PT422',message='app_api_invalid_input'; end if;
  ids:=array(select distinct x::uuid from jsonb_array_elements_text(raw_ids) x order by 1);
  if cardinality(ids)>50 or cardinality(ids)<>jsonb_array_length(raw_ids) or array_position(ids,null) is not null then
   raise exception using errcode='PT422',message='app_api_invalid_input';
  end if;
 end if;
 if p_action='create' then
  if cardinality(ids)=0 or jsonb_typeof(p_input->'purpose') is distinct from 'string'
   or length(btrim(p_input->>'purpose')) not between 1 and 1000 then
   raise exception using errcode='PT422',message='app_api_invalid_input';
  end if;
  select * into publication from amux.app_api_document_publications where app_id=target order by version desc limit 1;
  if not found then raise exception using errcode='PT404',message='app_api_not_found'; end if;
  insert into amux.app_api_requests(team_id,environment_id,caller_app_id,target_app_id,requester_user_id,purpose,document_id,document_version)
   values(tid,gateway,caller,target,p_caller_user_id,p_input->>'purpose',publication.document_id,publication.version) returning * into r;
  insert into amux.app_api_request_items(request_id,operation_id,document_id,method,path)
   select r.id,o.id,v.document_id,o.method,o.path from amux.app_api_operations o
    join amux.app_api_operation_versions v on v.operation_id=o.id and v.document_id=r.document_id
    where o.app_id=target and o.id=any(ids) and o.retiring_at is null and o.retired_at is null;
  get diagnostics n=row_count;
  if n<>cardinality(ids) then raise exception using errcode='PT404',message='app_api_not_found'; end if;
 elsif p_action='decision' then
  if (p_input->>'callerAppId')::uuid is distinct from caller or exists(select from unnest(ids) x where not exists(
   select from amux.app_api_request_items where request_id=rid and operation_id=x)) then
   raise exception using errcode='PT422',message='app_api_invalid_input';
  end if;
  if p_input->>'previewToken' is distinct from encode(sha256(convert_to(previous::text,'UTF8')),'hex') then
   raise exception using errcode='PT409',message='app_api_version_conflict';
  end if;
  if cardinality(ids)>0 then
   perform amux.app_api_stage_one_lock_admin(caller,r.requester_user_id);
   perform 1 from amux.actors x join amux.members m on m.id=x.id
    where x.team_id=tid and x.user_id=r.requester_user_id and x.actor_type='member' and m.status='active' for share;
   if not found then raise exception using errcode='PT403',message='app_api_forbidden'; end if;
  end if;
  foreach op in array ids loop
   route:=previous->'operations'->op::text;
   if route->>'state' is distinct from 'active' or exists(select from jsonb_array_elements_text(route->'callerAppIds') x
      where not (x::uuid=any(locked))) then
    raise exception using errcode='PT409',message='app_api_version_conflict';
   end if;
   -- Revalidate existing grants too. The lifecycle writer prepares a missing
   -- enrollment without reading the full gateway on every item.
   perform amux.app_api_operation_core(p_caller_user_id,'grant',target,jsonb_build_object(
    'operationId',op,'gatewayEnvironmentId',gateway,'callerAppId',caller,
    'expectedBindingVersion',route->'bindingVersion','expectedRouteVersion',route->'routeVersion',
    'idempotencyKey',gen_random_uuid()::text),p_ciphertexts);
  end loop;
  select count(*) into n from amux.app_api_request_items where request_id=rid;
  final_status:=case when cardinality(ids)=0 then 'rejected' when cardinality(ids)=n then 'approved' else 'partial' end;
 else
  final_status:='cancelled';
 end if;
 if p_action<>'create' then
  update amux.app_api_request_items set status=case when p_action='cancel' then 'cancelled'
   when operation_id=any(ids) then 'approved' else 'rejected' end where request_id=rid;
  update amux.app_api_requests set status=final_status,version=version+1 where id=rid returning * into r;
 end if;
 subsequent:=amux.app_api_request_state(r);
 insert into amux.app_api_request_audit(app_id,action,key,payload_hash,request_id,version,team_id,environment_id,
  caller_app_id,target_app_id,requester_user_id,actor_user_id,purpose,before_state,after_state,generation)
 values(p_app_id,p_action,key_input,fingerprint,r.id,r.version,tid,gateway,caller,target,r.requester_user_id,
  p_caller_user_id,r.purpose,previous,subsequent,(select generation from amux.app_api_environments where id=gateway));
 return amux.app_api_request_view(r,false);
exception when invalid_text_representation then raise exception using errcode='PT422',message='app_api_invalid_input';
end $$;

revoke all on function amux.app_api_request_state(amux.app_api_requests),
 amux.app_api_request_view(amux.app_api_requests,boolean),amux.app_api_requests(uuid,text,uuid,jsonb,jsonb)
 from public,anon,authenticated,service_role;
grant execute on function amux.app_api_requests(uuid,text,uuid,jsonb,jsonb) to service_role;
