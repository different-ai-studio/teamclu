-- Private intent and verification ledger only. Nothing here enqueues a
-- gateway write, changes an enrollment or grants access to the live proxy.
-- Retain immutable IDs for audit after a physical environment is gone.
create table amux.app_api_environment_edges (
  id uuid primary key,
  actor_id uuid not null, team_id uuid not null,
  caller_app_id uuid not null, caller_app_environment_id uuid not null,
  target_app_id uuid not null, target_app_environment_id uuid not null,
  gateway_environment_id uuid not null, operation_id uuid not null,
  method text not null, path text not null, initial_scope jsonb not null,
  current_request uuid, confirmed_request uuid, revoked_at timestamptz
);
create unique index app_api_environment_edge_active on amux.app_api_environment_edges
  (caller_app_environment_id,target_app_environment_id,operation_id) where revoked_at is null;
create table amux.app_api_environment_edge_attempts (
  request_id uuid primary key,
  edge_id uuid not null references amux.app_api_environment_edges(id),
  actor_id uuid not null,
  projection_generation bigint generated always as identity,
  context jsonb not null
);
-- A proof is also the audit event. The primary key prevents duplicate ACKs.
create table amux.app_api_environment_edge_audit (
  edge_id uuid not null references amux.app_api_environment_edges(id),
  request_id uuid not null, actor_id uuid not null,
  action text not null check(action in ('prepare','begin','caller','provider','gateway','revoke')),
  created_at timestamptz not null default clock_timestamp(),
  primary key(edge_id,request_id,action)
);
alter table amux.app_api_environment_edges enable row level security;
alter table amux.app_api_environment_edge_attempts enable row level security;
alter table amux.app_api_environment_edge_audit enable row level security;
revoke all on amux.app_api_environment_edges, amux.app_api_environment_edge_attempts,
  amux.app_api_environment_edge_audit from public,anon,authenticated,service_role;

-- A failed attempt leaves the serving pointer intact. An uninstall followed
-- by restoration of the very same pointer must still retire all old proofs.
alter table amux.app_environments add column api_serving_epoch bigint not null default 0;
create function amux.app_api_advance_serving_epoch() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  new.api_serving_epoch:=old.api_serving_epoch+
    (new.current_deployment_id is distinct from old.current_deployment_id)::integer;
  return new;
end $$;
create trigger advance_api_serving_epoch before update on amux.app_environments
  for each row execute function amux.app_api_advance_serving_epoch();

create function amux.app_api_prepare_environment_edge(
  actor uuid,caller uuid,ce uuid,target uuid,te uuid,op uuid,method text,path text,
  expected jsonb,request uuid) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
declare scope jsonb; e amux.app_api_environment_edges;
begin
  scope:=amux.app_api_resolve_environment_edge(actor,caller,ce,target,te,op,method,path);
  if scope is null or scope is distinct from expected or request is null then
    raise exception 'stale_edge' using errcode='PT409';
  end if;
  insert into amux.app_api_environment_edges(id,actor_id,team_id,caller_app_id,caller_app_environment_id,
    target_app_id,target_app_environment_id,gateway_environment_id,operation_id,method,path,initial_scope)
    values(request,actor,(scope->>'teamId')::uuid,caller,ce,target,te,(scope->>'gatewayEnvironmentId')::uuid,
      op,method,path,scope) on conflict do nothing;
  if found then
    insert into amux.app_api_environment_edge_audit values(request,request,actor,'prepare');
  else
    select * into e from amux.app_api_environment_edges where id=request and revoked_at is null;
    if not found or (e.actor_id,e.caller_app_id,e.caller_app_environment_id,e.target_app_id,
        e.target_app_environment_id,e.operation_id,e.method,e.path,e.initial_scope)
        is distinct from (actor,caller,ce,target,te,op,method,path,scope) then
      raise exception 'edge_conflict' using errcode='PT409';
    end if;
  end if;
  return request;
end $$;

-- IDs never change. Read them first to preserve the B1 app -> environment
-- lock order, then re-read the mutable grant state under those locks.
create function amux.app_api_lock_environment_edge(edge uuid) returns amux.app_api_environment_edges
language plpgsql set search_path=pg_catalog as $$
declare e amux.app_api_environment_edges;
begin
  select * into e from amux.app_api_environment_edges where id=edge;
  if not found then raise exception 'missing_edge' using errcode='PT404'; end if;
  perform amux.lock_environment_snapshots(array[e.caller_app_id,e.target_app_id],
    array[e.caller_app_environment_id,e.target_app_environment_id]);
  select * into strict e from amux.app_api_environment_edges where id=edge for update;
  return e;
end $$;

create function amux.app_api_environment_edge_context(e amux.app_api_environment_edges,actor uuid)
returns jsonb language plpgsql set search_path=pg_catalog as $$
declare scope jsonb; c amux.app_api_enrollments; p amux.app_api_enrollments; g bigint;
begin
  if e.revoked_at is not null then return null; end if;
  scope:=amux.app_api_resolve_environment_edge(actor,e.caller_app_id,e.caller_app_environment_id,
    e.target_app_id,e.target_app_environment_id,e.operation_id,e.method,e.path);
  -- Both pointers reference verified_id, generated only for succeeded
  -- deployments with verified_at. A route replacement needs a new grant.
  if scope->>'routeId' is distinct from e.initial_scope->>'routeId'
     or scope->>'bindingVersion' is distinct from e.initial_scope->>'bindingVersion'
     or (scope->>'gatewayEnvironmentId')::uuid is distinct from e.gateway_environment_id
     or (scope->>'teamId')::uuid is distinct from e.team_id or scope->>'callerDeploymentId' is null
     or scope->>'targetDeploymentId' is null then return null; end if;
  select generation into strict g from amux.app_api_environments where id=e.gateway_environment_id for share;
  c:=amux.app_api_environment_identity(e.gateway_environment_id,e.caller_app_id,e.caller_app_environment_id,'caller');
  p:=amux.app_api_environment_identity(e.gateway_environment_id,e.target_app_id,e.target_app_environment_id,'provider');
  if c.reservation_id is null or p.reservation_id is null then return null; end if;
  return scope || jsonb_build_object('gatewayGeneration',g::text,'edgeId',e.id,
    'callerArtifact',(select jsonb_build_array(d.generation::text,d.artifact_digest,d.version,d.git_sha)
      from amux.app_environment_deployments d where d.verified_id=(scope->>'callerDeploymentId')::uuid
        and d.environment_id=e.caller_app_environment_id),
    'targetArtifact',(select jsonb_build_array(d.generation::text,d.artifact_digest,d.version,d.git_sha)
      from amux.app_environment_deployments d where d.verified_id=(scope->>'targetDeploymentId')::uuid
        and d.environment_id=e.target_app_environment_id),
    'callerIdentity',jsonb_build_array(c.reservation_id,c.revision,c.version,c.state),
    'providerIdentity',jsonb_build_array(p.reservation_id,p.revision,p.version,p.state,p.thumbprint),
    'callerEpoch',(select api_serving_epoch::text from amux.app_environments where id=e.caller_app_environment_id),
    'targetEpoch',(select api_serving_epoch::text from amux.app_environments where id=e.target_app_environment_id));
end $$;

-- The challenge is for trusted deployment observers only. It is not a
-- capability. Never expose it or the ACK interface to application clients.
create function amux.app_api_begin_environment_edge(actor uuid,edge uuid,request uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_api_environment_edges; a amux.app_api_environment_edge_attempts; facts jsonb;
begin
  e:=amux.app_api_lock_environment_edge(edge);
  facts:=amux.app_api_environment_edge_context(e,actor);
  if facts is null or request is null then raise exception 'edge_unavailable' using errcode='PT409'; end if;
  insert into amux.app_api_environment_edge_attempts(request_id,edge_id,actor_id,context)
    values(request,edge,actor,facts) on conflict do nothing returning * into a;
  if found then
    update amux.app_api_environment_edges set current_request=request where id=edge;
    insert into amux.app_api_environment_edge_audit values(edge,request,actor,'begin');
  else
    select * into a from amux.app_api_environment_edge_attempts where request_id=request;
    if e.current_request is distinct from request or (a.edge_id,a.actor_id,a.context) is distinct from
      (edge,actor,facts) then raise exception 'edge_conflict' using errcode='PT409'; end if;
  end if;
  return facts||jsonb_build_object('requestId',request,'projectionGeneration',a.projection_generation::text);
end $$;

create function amux.app_api_confirm_environment_edge(request uuid,side text,proof jsonb)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_api_environment_edges; a amux.app_api_environment_edge_attempts;
begin
  if side is null or side not in ('caller','provider','gateway') then return false; end if;
  select * into a from amux.app_api_environment_edge_attempts where request_id=request;
  if not found or proof is distinct from (a.context||jsonb_build_object(
      'requestId',request,'projectionGeneration',a.projection_generation::text)) then return false; end if;
  e:=amux.app_api_lock_environment_edge(a.edge_id);
  if e.current_request is distinct from request or
    amux.app_api_environment_edge_context(e,a.actor_id) is distinct from a.context then return false; end if;
  insert into amux.app_api_environment_edge_audit values(e.id,request,a.actor_id,side) on conflict do nothing;
  if found and (select count(*) from amux.app_api_environment_edge_audit
      where edge_id=e.id and request_id=request and action in ('caller','provider','gateway'))=3 then
    update amux.app_api_environment_edges set confirmed_request=request where id=e.id;
  end if;
  return true;
exception when sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' then return false;
end $$;

-- Checks staged ACKs only. This is not authorization to invoke the API.
create function amux.app_api_environment_edge_ready(edge uuid)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_api_environment_edges; a amux.app_api_environment_edge_attempts; facts jsonb;
  -- New attempts fence callbacks. Already confirmed serving facts survive
  -- failed deploys and unrelated updates to a shared gateway's queue.
  transient text[]:=array['callerGeneration','targetGeneration','callerRevision','targetRevision','gatewayGeneration',
    'documentId','documentVersion'];
begin
  e:=amux.app_api_lock_environment_edge(edge);
  if e.revoked_at is not null or e.confirmed_request is null then return false; end if;
  select * into strict a from amux.app_api_environment_edge_attempts where request_id=e.confirmed_request;
  facts:=amux.app_api_environment_edge_context(e,a.actor_id);
  return facts is not null and (facts-transient)=(a.context-transient);
exception when sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' then return false;
end $$;

-- Removing access does not require the old route or credentials to still
-- exist. Resolve the immutable target and current admin, never a default.
create function amux.app_api_revoke_environment_edge(actor uuid,edge uuid)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare e amux.app_api_environment_edges; t jsonb;
begin
  e:=amux.app_api_lock_environment_edge(edge);
  t:=amux.read_environment_snapshot(actor,e.target_app_id,e.target_app_environment_id);
  if not amux.app_api_environment_admin(actor,t) or (t->>'teamId')::uuid is distinct from e.team_id then
    raise exception 'app_api_forbidden' using errcode='PT403';
  end if;
  if (t @> '{"protected":false}') is not true then
    raise exception 'protected_environment' using errcode='PT409';
  end if;
  if e.revoked_at is null then
    update amux.app_api_environment_edges set revoked_at=clock_timestamp(),current_request=null,
      confirmed_request=null where id=edge;
    insert into amux.app_api_environment_edge_audit values(edge,edge,actor,'revoke');
  end if;
  return true;
end $$;

revoke all on function amux.app_api_advance_serving_epoch(),
  amux.app_api_lock_environment_edge(uuid),amux.app_api_environment_edge_context(amux.app_api_environment_edges,uuid)
  from public,anon,authenticated,service_role;
revoke all on function amux.app_api_prepare_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text,jsonb,uuid),
  amux.app_api_begin_environment_edge(uuid,uuid,uuid),amux.app_api_confirm_environment_edge(uuid,text,jsonb),
  amux.app_api_environment_edge_ready(uuid),amux.app_api_revoke_environment_edge(uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function amux.app_api_prepare_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text,jsonb,uuid),
  amux.app_api_begin_environment_edge(uuid,uuid,uuid),amux.app_api_confirm_environment_edge(uuid,text,jsonb),
  amux.app_api_environment_edge_ready(uuid),amux.app_api_revoke_environment_edge(uuid,uuid) to service_role;
