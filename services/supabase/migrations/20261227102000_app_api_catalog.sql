-- Stage 2A is single-application-environment only. Scope identities to the
-- owning App, never to a gateway. A1 will add the initial app_environment_id.
create table amux.app_api_documents (
 id uuid primary key default gen_random_uuid(),
 app_id uuid not null, team_id uuid not null,
 version integer not null check (version > 0),
 base_version integer not null check (base_version >= 0 and base_version < version),
 digest text not null check (digest ~ '^[0-9a-f]{64}$'),
 source_commit text, deployment_id uuid,
 author_user_id uuid not null, created_at timestamptz not null default now(),
 foreign key (app_id,team_id) references amux.apps(id,team_id) on delete cascade,
 unique (app_id,version), unique (app_id,id)
);
create table amux.app_api_operations (
 id uuid primary key default gen_random_uuid(),
 app_id uuid not null references amux.apps(id) on delete cascade,
 method text not null check (method in ('GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS')),
 path text not null check (octet_length(path)<=512 and path ~ '^/internal/api/v1/[A-Za-z0-9_~-]+(/[A-Za-z0-9_~.-]+)*$'
   and path !~ '/\.{1,2}(/|$)'),
 retired_at timestamptz,
 unique (app_id,id)
);
create unique index app_api_operation_active on amux.app_api_operations(app_id,method,path) where retired_at is null;
create table amux.app_api_operation_versions (
 app_id uuid not null, document_id uuid not null, operation_id uuid not null,
 -- Only the validated FC projection. Never store raw YAML, servers or source.
 spec jsonb not null, structure_hash text, content_hash text,
 primary key (document_id,operation_id),
 foreign key (app_id,document_id) references amux.app_api_documents(app_id,id) on delete cascade,
 foreign key (app_id,operation_id) references amux.app_api_operations(app_id,id) on delete cascade
);
create table amux.app_api_catalog_receipts (
 app_id uuid not null, key text not null, actor_user_id uuid not null,
 action text not null check (action in ('draft','publish')),
 payload_hash bytea not null, document_id uuid not null,
 created_at timestamptz not null default now(),
 primary key (app_id,key),
 foreign key (app_id,document_id) references amux.app_api_documents(app_id,id) on delete cascade
);
-- Publication is an append-only event, not an update to a draft.
create table amux.app_api_document_publications (
 app_id uuid not null, document_id uuid primary key, version integer not null,
 publisher_user_id uuid not null, compatibility_policy text not null, migration_notes text not null,
 published_at timestamptz not null default now(),
 unique (app_id,version),
 foreign key (app_id,document_id) references amux.app_api_documents(app_id,id) on delete cascade
);
alter table amux.app_api_documents enable row level security;
alter table amux.app_api_operations enable row level security;
alter table amux.app_api_operation_versions enable row level security;
alter table amux.app_api_catalog_receipts enable row level security;
alter table amux.app_api_document_publications enable row level security;
revoke all on amux.app_api_documents, amux.app_api_operations, amux.app_api_operation_versions,
 amux.app_api_catalog_receipts, amux.app_api_document_publications from public, anon, authenticated, service_role;

create function amux.app_api_catalog_diff(d amux.app_api_documents, gateway uuid, is_admin boolean)
returns jsonb language sql stable set search_path=pg_catalog,amux as $$
 with previous as (
  select v.* from amux.app_api_operation_versions v join amux.app_api_document_publications p
    on p.document_id=v.document_id where p.app_id=d.app_id and p.version=d.base_version
 ), proposed as (
  select * from amux.app_api_operation_versions where document_id=d.id
 )
 select coalesce(jsonb_agg(jsonb_build_object(
   'id',o.id,'method',o.method,'path',o.path,'affectedCallerCount',impact.n,
   'change',case when a.operation_id is null then 'added'
                 when b.operation_id is null then 'removed'
                 when a.structure_hash is null or b.structure_hash is null
                   or a.content_hash is null or b.content_hash is null then 'unknown'
                 when a.structure_hash<>b.structure_hash then 'structural'
                 when a.content_hash<>b.content_hash then 'documentation'
                 else 'unchanged' end
  ) || case when is_admin then jsonb_build_object('callerAppIds',impact.ids) else '{}'::jsonb end
  order by o.path,o.method),'[]'::jsonb)
 from previous a full join proposed b using(operation_id)
 join amux.app_api_operations o on o.id=coalesce(a.operation_id,b.operation_id)
 cross join lateral (
  select count(*) n,coalesce(jsonb_agg(c.caller_app_id order by c.caller_app_id),'[]'::jsonb) ids
  from amux.app_api_stage_one_routes r join amux.app_api_stage_one_route_callers c on r.id=c.route_id
  where r.environment_id=gateway and r.target_app_id=d.app_id and r.team_id=d.team_id
    and r.method=o.method and r.path=o.path and r.enabled
 ) impact;
$$;

create function amux.app_api_catalog_provider(
 p_caller_user_id uuid,p_action text,p_team_id uuid,p_app_id uuid,p_input jsonb)
returns jsonb language plpgsql set search_path=pg_catalog,amux as $$
declare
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
 perform 1 from amux.actors x join amux.members m on m.id=x.id
  where x.team_id=a.team_id and x.user_id=p_caller_user_id and x.actor_type='member' and m.status='active' for share;
 if not found then raise exception using errcode='PT403',message='app_api_forbidden'; end if;
 -- Lock write witnesses, including delegations. Publication additionally uses
 -- the exact existing administrator check before replaying any receipt.
 perform 1 from amux.app_delegations where delegate_user_id=p_caller_user_id order by principal_user_id for share;
 perform 1 from amux.app_grants where app_id=a.id order by id for share;
 select level into access_level from amux.app_access_for_user(a.id,p_caller_user_id);
 if access_level is null or access_level not in ('admin','write') then
  raise exception using errcode='PT403',message='app_api_forbidden';
 end if;
 if p_action='publish' or (p_action='diff' and access_level='admin') then
  perform amux.app_api_stage_one_lock_admin(a.id,p_caller_user_id);
 end if;
 if exists(select from amux.app_api_enrollments where app_id=a.id and environment_id<>gateway)
 or exists(select from amux.app_api_callers where app_id=a.id and environment_id<>gateway)
 or exists(select from amux.app_api_signing_keys where app_id=a.id and environment_id<>gateway)
 or exists(select from amux.app_api_stage_one_routes where target_app_id=a.id and environment_id<>gateway)
 -- A disabled route can retain its caller set without provisioning any role.
 or exists(select from amux.app_api_stage_one_route_callers c
   join amux.app_api_stage_one_routes r on r.id=c.route_id
   where c.caller_app_id=a.id and r.environment_id<>gateway)
 or exists(select from amux.app_api_stage_one_deploy_receipts where app_id=a.id and environment_id<>gateway) then
  raise exception using errcode='PT409',message='app_api_ambiguous_environment';
 end if;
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
  if exists(select v.operation_id from amux.app_api_operation_versions v join amux.app_api_document_publications p
    on p.document_id=v.document_id where p.app_id=a.id and p.version=published
    except select operation_id from amux.app_api_operation_versions where document_id=d.id) then
   raise exception using errcode='PT409',message='app_api_removal_blocked';
  end if;
  insert into amux.app_api_document_publications(app_id,document_id,version,publisher_user_id,compatibility_policy,migration_notes)
   values(a.id,d.id,d.version,p_caller_user_id,p_input->>'compatibilityPolicy',p_input->>'migrationNotes');
 end if;
 insert into amux.app_api_catalog_receipts(app_id,key,actor_user_id,action,payload_hash,document_id)
  values(a.id,idem,p_caller_user_id,p_action,fingerprint,d.id);
 return result;
end $$;
revoke all on function amux.app_api_catalog_diff(amux.app_api_documents,uuid,boolean),
 amux.app_api_catalog_provider(uuid,text,uuid,uuid,jsonb) from public,anon,authenticated,service_role;
