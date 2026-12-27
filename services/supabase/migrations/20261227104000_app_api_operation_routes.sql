-- Stage 2B. The environment here is a gateway, not an App Environment.
-- Historical bindings remain as tombstones even after a physical route is reused.
alter table amux.app_api_operations add column retiring_at timestamptz;
create table amux.app_api_operation_routes (
 operation_id uuid not null references amux.app_api_operations(id) on delete cascade,
 environment_id uuid not null references amux.app_api_environments(id),
 route_id uuid not null references amux.app_api_stage_one_routes(id) on delete cascade,
 binding_version integer not null check(binding_version>0),
 retirement_generation bigint,
 primary key(operation_id,environment_id), unique(route_id,binding_version)
);
create unique index app_api_operation_route_live on amux.app_api_operation_routes(route_id)
 where retirement_generation is null;
create table amux.app_api_operation_receipts (
 app_id uuid not null references amux.apps(id) on delete cascade,
 key text not null, actor_user_id uuid not null, payload_hash bytea not null,
 before_view jsonb not null, after_view jsonb not null, action text not null,
 created_at timestamptz not null default now(), primary key(app_id,key)
);
alter table amux.app_api_operation_routes enable row level security;
alter table amux.app_api_operation_receipts enable row level security;
revoke all on amux.app_api_operation_routes,amux.app_api_operation_receipts from public,anon,authenticated,service_role;

-- Both generations of legacy writers keep their original ACL and validation.
-- Extract the existing write implementations rather than fork provisioning.
alter function amux.app_api_stage_one_put_route(uuid,uuid,uuid,uuid,integer,jsonb,text,uuid[])
 rename to app_api_stage_one_put_core;
create function amux.app_api_default_put_core(
 p_caller_user_id uuid,p_environment_id uuid,p_target_app_id uuid,p_route_id uuid,p_expected_version integer,
 p_input jsonb,p_idempotency_key text,p_ciphertexts jsonb,p_new_caller uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
declare
 result jsonb; tid uuid; callers uuid[]; aid uuid; candidate text; provider amux.app_api_enrollments;
 prior amux.app_api_stage_one_idempotency; k amux.app_api_signing_keys; c amux.app_api_callers; deployed uuid;
begin
 -- Serialize retries on the target and all requested apps before looking
 -- for a receipt. The stage-one RPC still validates the entire payload,
 -- locks admin witnesses, route UUID and environment, and normalizes callers.
 if jsonb_typeof(p_input->'callerAppIds') is distinct from 'array' then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 if jsonb_array_length(p_input->'callerAppIds')>100 or jsonb_typeof(p_ciphertexts) is distinct from 'object' then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 begin
  callers:=array(select x::uuid from jsonb_array_elements_text(p_input->'callerAppIds') x order by 1);
 exception when invalid_text_representation then
  raise exception using errcode='PT422',message='app_api_invalid_callers';
 end;
 perform 1 from amux.apps where id=any(array_append(callers,p_target_app_id)) order by id for update;
 select * into prior from amux.app_api_stage_one_idempotency
  where environment_id=p_environment_id and key=p_idempotency_key;
 result:=amux.app_api_stage_one_put_core($1,$2,$3,$4,$5,$6,$7);
 tid:=amux.app_api_enrollment_lock($2,$3,$1,array(select team_id from amux.apps where id=$3));
 perform 1 from amux.app_links where app_id=any(callers) and team_id=tid order by app_id for share;
 if exists(select from unnest(callers) x where not amux.app_api_registry_allowed($2,x,array[tid])) then
  raise exception using errcode='PT403',message='app_api_forbidden';
 end if;
 if prior.key is not null then
  if prior.default_team_id is distinct from tid or not exists(
   select from amux.app_api_stage_one_routes where id=$4 and environment_id=$2 and target_app_id=$3
    and team_id=tid and version=(result->>'version')::integer and desired_generation=(result->>'desiredGeneration')::bigint
  ) then raise exception using errcode='PT409',message='app_api_idempotency_conflict';end if;
  return result;
 end if;
 update amux.app_api_stage_one_idempotency set default_team_id=tid where environment_id=$2 and key=$7;
 if not (p_input->>'enabled')::boolean then return result;end if;
 if exists(select from amux.apps where id=any(array_append(callers,$3))
  and (fc_status in ('uninstalling','uninstalled','uninstall_failed') or undeploy_operation is not null)) then
  raise exception using errcode='PT403',message='app_api_forbidden';
 end if;
 if exists(select from amux.app_api_enrollments where environment_id=$2 and state='suspended'
  and ((app_id=$3 and role='provider') or (app_id=any(callers) and role='caller'))) then
  raise exception using errcode='PT409',message='app_api_not_ready';
 end if;
 -- Two batches of four within the renewal TTL. Count enabled targets,
 -- never retained identities, and never block a withdrawal.
 if (select count(distinct target_app_id) from amux.app_api_stage_one_routes
     where environment_id=$2 and enabled and target_app_id<>$3)>=8 then
  raise exception using errcode='PT409',message='app_api_provider_limit';
 end if;
 -- A delta may retain pre-1B callers without enrollment records. Only
 -- prepare the new identity. Full Stage 1B PUT still prepares every caller.
 foreach aid in array callers loop
  if p_new_caller is not null and aid<>p_new_caller then continue; end if;
  if exists(select from amux.app_api_enrollments where environment_id=$2 and team_id=tid
    and app_id=aid and role='caller') then continue;end if;
  candidate:=p_ciphertexts->>aid::text;
  if jsonb_typeof(p_ciphertexts->aid::text) is distinct from 'string' or length(btrim(candidate)) not between 1 and 1500 then
   raise exception using errcode='PT422',message='app_api_invalid_input';
  end if;
  select * into c from amux.app_api_ensure_caller($2,aid,gen_random_uuid()::text,candidate);
  select d.attempt_id into deployed from amux.app_api_stage_one_deploy_receipts d
   join amux.app_secrets s on s.app_id=d.app_id and s.kind=c.secret_kind
   join amux.apps a on a.id=d.app_id and a.fc_status='live' and a.deployed_revision=d.app_revision and a.fc_function_name=d.function_name
   where d.attempt_id=c.deployed_attempt_id and d.app_id=aid and d.team_id=tid and d.environment_id=$2
   and d.caller_id=c.id and d.caller_revision=c.credential_revision and c.deployed_revision=d.caller_revision
   and c.deployed_app_revision=d.app_revision and d.caller_ciphertext_hash=encode(sha256(convert_to(s.ciphertext,'UTF8')),'hex');
  insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state,attempt_id,grant_managed)
   values($2,tid,aid,'caller',case when deployed is null then 'waiting_deploy' else 'ready' end,deployed,true);
 end loop;
 select * into provider from amux.app_api_enrollments where environment_id=$2 and team_id=tid
  and app_id=$3 and role='provider' for update;
 select * into k from amux.app_api_signing_keys where environment_id=$2 and app_id=$3 for update;
 if provider.reservation_id is null then
  select d.attempt_id into deployed from amux.app_api_stage_one_deploy_receipts d
   join amux.apps a on a.id=d.app_id and a.fc_status='live' and a.deployed_revision=d.app_revision and a.fc_function_name=d.function_name
   where d.attempt_id=k.deployed_attempt_id and d.app_id=$3 and d.team_id=tid and d.environment_id=$2
   and d.signing_key_id=k.key_id and d.signing_key_revision=k.revision;
  insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state,attempt_id,thumbprint,grant_managed)
   values($2,tid,$3,'provider',case when k.app_id is null then 'provisioning_key' else 'waiting_projection' end,deployed,
     (select public_key_thumbprint from amux.app_api_stage_one_deploy_receipts where attempt_id=deployed),true)
   returning * into provider;
 end if;
 if k.app_id is null and provider.grant_managed and provider.state in ('provisioning_key','waiting_projection') then
  update amux.app_api_enrollments set state='provisioning_key' where reservation_id=provider.reservation_id
   and state='waiting_projection';
  insert into amux.app_api_key_jobs(reservation_id,environment_id,app_id,revision)
   values(provider.reservation_id,$2,$3,1) on conflict(reservation_id) do nothing;
 end if;
 return result;
end $$;

revoke all on function amux.app_api_stage_one_put_core(uuid,uuid,uuid,uuid,integer,jsonb,text,uuid[]),
 amux.app_api_default_put_core(uuid,uuid,uuid,uuid,integer,jsonb,text,jsonb,uuid) from public,anon,authenticated,service_role;

create function amux.app_api_operation_scope(gateway uuid,aid uuid,tid uuid)
returns void language plpgsql set search_path=pg_catalog,amux as $$
begin
 perform 1 from amux.app_links l join amux.teams t on t.id=l.team_id
  where l.app_id=aid and l.team_id=tid for share;
 if not found or not amux.app_api_registry_allowed(gateway,aid,array[tid]) then
  raise exception using errcode='PT404',message='app_api_not_found';
 end if;
 if exists(select from amux.app_api_enrollments where app_id=aid and environment_id<>gateway)
 or exists(select from amux.app_api_callers where app_id=aid and environment_id<>gateway)
 or exists(select from amux.app_api_signing_keys where app_id=aid and environment_id<>gateway)
 or exists(select from amux.app_api_stage_one_routes where target_app_id=aid and environment_id<>gateway)
 or exists(select from amux.app_api_stage_one_route_callers c join amux.app_api_stage_one_routes r on r.id=c.route_id
   where c.caller_app_id=aid and r.environment_id<>gateway)
 or exists(select from amux.app_api_stage_one_deploy_receipts where app_id=aid and environment_id<>gateway) then
  raise exception using errcode='PT409',message='app_api_ambiguous_environment';
 end if;
end $$;

-- Run after the core locks the target and environment. Raising rolls back the
-- full replacement, including any job or provisioning, even for an old replay.
create function amux.app_api_check_unmanaged(target uuid,route uuid,payload jsonb)
returns void language plpgsql set search_path=pg_catalog,amux as $$
begin
 if exists(select from amux.app_api_operation_routes where route_id=route)
 or exists(select from amux.app_api_operations o
  where o.app_id=target and o.method=payload->>'method' and o.path=payload->>'path'
   and (o.retiring_at is not null or exists(select from amux.app_api_operation_routes where operation_id=o.id))) then
  raise exception using errcode='PT409',message='app_api_route_managed';
 end if;
end $$;
create function amux.app_api_stage_one_put_route(p_caller_user_id uuid,p_environment_id uuid,p_target_app_id uuid,
 p_route_id uuid,p_expected_version integer,p_input jsonb,p_idempotency_key text,p_app_allowlist uuid[] default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
declare result jsonb;
begin
 result:=amux.app_api_stage_one_put_core($1,$2,$3,$4,$5,$6,$7,$8);
 perform amux.app_api_check_unmanaged($3,$4,$6);
 return result;
end $$;
create or replace function amux.app_api_default_put_route(p_caller_user_id uuid,p_environment_id uuid,p_target_app_id uuid,
 p_route_id uuid,p_expected_version integer,p_input jsonb,p_idempotency_key text,p_ciphertexts jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
declare result jsonb;
begin
 result:=amux.app_api_default_put_core($1,$2,$3,$4,$5,$6,$7,$8,null);
 perform amux.app_api_check_unmanaged($3,$4,$6);
 return result;
end $$;

-- Only the complete direct ACK (after all routes are recorded) can release
-- the path. A generation bump or an uncertain Admin write is not evidence.
create function amux.app_api_retirement_ack() returns trigger
language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
 if new.publisher_instance='cloud-api-direct-v1' and exists(
  select from amux.app_api_environments e join amux.app_api_jobs j on j.environment_id=e.id
   and j.generation=e.applied_generation and j.id=new.job_id and j.state='succeeded'
   and j.publisher_snapshot_hash=new.snapshot_hash and j.stage_one_publisher_owned
   and j.publisher_ack_lease_fingerprint is not null
  where e.id=new.environment_id and e.applied_generation=new.generation and e.direct_write_hash is null
 ) then
  update amux.app_api_operations o set retired_at=clock_timestamp()
  from amux.app_api_operation_routes b join amux.app_api_stage_one_routes r on r.id=b.route_id
  where o.id=b.operation_id and b.environment_id=new.environment_id
    and b.retirement_generation<=new.generation and o.retiring_at is not null and o.retired_at is null
    and not r.enabled and not exists(select from amux.app_api_stage_one_route_callers where route_id=r.id)
    and not exists(select from amux.app_api_direct_routes d where d.environment_id=new.environment_id
     and d.target_app_id=o.app_id and d.method=o.method and d.path=o.path);
 end if;
 return new;
end $$;
create trigger app_api_retirement_ack after update of direct_routes_hash on amux.app_api_gateway_releases
 for each row when (new.direct_routes_hash is not null) execute function amux.app_api_retirement_ack();

create function amux.app_api_operation_view(op uuid,gateway uuid) returns jsonb
language sql stable set search_path=pg_catalog,amux as $$
 select jsonb_build_object('operationId',o.id,
  'state',case when o.retired_at is not null then 'retired' when o.retiring_at is not null then 'retiring' else 'active' end,
  'bound',b.operation_id is not null,'bindingVersion',coalesce(b.binding_version,0),
  'routeId',r.id,'routeVersion',coalesce(r.version,0),'enabled',coalesce(r.enabled,false),
  'callerAppIds',array(select caller_app_id from amux.app_api_stage_one_route_callers where route_id=r.id order by 1))
 from amux.app_api_operations o
 left join amux.app_api_operation_routes b on b.operation_id=o.id and b.environment_id=gateway
 left join amux.app_api_stage_one_routes r on r.environment_id=gateway and r.target_app_id=o.app_id
  and r.method=o.method and r.path=o.path and (o.retired_at is null or b.route_id=r.id and not exists(
   select from amux.app_api_operation_routes n where n.route_id=r.id and n.binding_version>b.binding_version))
 where o.id=op;
$$;

-- One mutation boundary for direct grants and approved request items. Lock
-- all prospective App rows before taking the gateway lock. An intervening
-- replacement changes the version and forces the user to preview again.
create function amux.app_api_operation_core(
 p_caller_user_id uuid,p_action text,p_app_id uuid,p_input jsonb,p_ciphertexts jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
declare
 op uuid:=(p_input->>'operationId')::uuid; gateway uuid:=(p_input->>'gatewayEnvironmentId')::uuid;
 own_access boolean:=p_action in ('own','withdraw'); writing boolean:=p_action not in ('own','preview');
 caller uuid:=case when own_access then p_app_id when p_action in ('grant','revoke') then (p_input->>'callerAppId')::uuid end;
 o amux.app_api_operations; tid uuid; prior amux.app_api_operation_receipts;
 idem text:=p_input->>'idempotencyKey'; fingerprint bytea; before_state jsonb; current_state jsonb;
 route uuid; version integer; callers uuid[]; generation_id bigint; aid uuid;
begin
 if p_action is null or p_action not in ('own','preview','withdraw','bind','grant','revoke','retire')
  or (p_action in ('grant','revoke') and caller is null)
  or (writing and (coalesce(length(btrim(idem)),0)<1 or length(idem)>200)) then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 select * into o from amux.app_api_operations where id=op;
 if not found or (not own_access and o.app_id is distinct from p_app_id) then
  raise exception using errcode='PT404',message='app_api_not_found';
 end if;
 perform 1 from amux.apps where id in (o.app_id,caller) or (p_action='grant' and id in (
   select c.caller_app_id from amux.app_api_stage_one_routes r join amux.app_api_stage_one_route_callers c on c.route_id=r.id
    where r.target_app_id=o.app_id and r.environment_id=gateway and r.method=o.method and r.path=o.path))
  order by id for update;
 select team_id into tid from amux.apps where id=o.app_id;
 -- A second gateway may appear after adoption. It must not strand the
 -- original grant behind the legacy PUT fence. Only an exact persisted
 -- binding permits this exception; never choose a gateway for a new grant.
 if p_action in ('preview','own','withdraw','revoke') and exists(
   select from amux.app_api_operation_routes b
    join amux.app_api_stage_one_routes r on r.id=b.route_id and r.environment_id=b.environment_id
    where b.operation_id=o.id and b.environment_id=gateway and r.target_app_id=o.app_id
     and r.team_id=tid and r.method=o.method and r.path=o.path
 ) then
  perform 1 from amux.app_links where app_id=o.app_id and team_id=tid for share;
  if not found or not amux.app_api_registry_allowed(gateway,o.app_id,array[tid]) then
   raise exception using errcode='PT404',message='app_api_not_found';
  end if;
 else
  perform amux.app_api_operation_scope(gateway,o.app_id,tid);
 end if;
 -- An exact existing binding selects this gateway for inspection and subtraction.
 -- A caller's unrelated gateway must never make this provider unable to revoke.
 if p_action='grant' then
  perform amux.app_api_operation_scope(gateway,caller,tid);
 elsif caller is not null then
  perform 1 from amux.app_links where app_id=caller and team_id=tid for share;
  if not found or not amux.app_api_registry_allowed(gateway,caller,array[tid]) then
   raise exception using errcode='PT404',message='app_api_not_found';
  end if;
 end if;
 if p_action='grant' then
  select id into route from amux.app_api_stage_one_routes where target_app_id=o.app_id and environment_id=gateway
   and method=o.method and path=o.path;
  route:=coalesce(route,gen_random_uuid());
  perform pg_advisory_xact_lock(hashtextextended(route::text,0));
 end if;
 perform amux.app_api_enrollment_lock(gateway,p_app_id,p_caller_user_id,array[tid]);
 select * into o from amux.app_api_operations where id=op for update;
 if not found or not exists(
   select from amux.app_api_operation_versions v join amux.app_api_document_publications p on p.document_id=v.document_id
   where v.operation_id=op and p.app_id=o.app_id and (o.retiring_at is not null
     or p.version=(select max(pub.version) from amux.app_api_document_publications pub where pub.app_id=o.app_id))
 ) then raise exception using errcode='PT404',message='app_api_not_found'; end if;
 before_state:=amux.app_api_operation_view(op,gateway);
 route:=coalesce((before_state->>'routeId')::uuid,route);
 version:=(before_state->>'routeVersion')::integer;
 callers:=array(select x::uuid from jsonb_array_elements_text(before_state->'callerAppIds') x);
 if writing then
  fingerprint:=sha256(convert_to(jsonb_build_array(p_action,p_input)::text,'UTF8'));
  select * into prior from amux.app_api_operation_receipts where app_id=p_app_id and key=idem;
  if found then
   if prior.actor_user_id<>p_caller_user_id or prior.payload_hash<>fingerprint
    or prior.after_view-'state'<>before_state-'state' or (p_action<>'retire' and prior.after_view<>before_state) then
    raise exception using errcode='PT409',message='app_api_idempotency_conflict';
   end if;
  elsif o.retiring_at is not null or o.retired_at is not null then
   raise exception using errcode='PT409',message='app_api_operation_inactive';
  elsif p_input->'expectedBindingVersion' is distinct from before_state->'bindingVersion'
   or p_input->'expectedRouteVersion' is distinct from before_state->'routeVersion' then
   raise exception using errcode='PT409',message='app_api_version_conflict';
  elsif not (before_state->>'bound')::boolean and version>0 and p_action not in ('bind','withdraw') then
   raise exception using errcode='PT409',message='app_api_binding_required';
  end if;
 end if;

 if writing and prior.key is null then
  if p_action='bind' and (version=0 or (before_state->>'bound')::boolean) then
   raise exception using errcode='PT409',message='app_api_version_conflict';
  end if;
  if p_action='grant' and (not (before_state->>'enabled')::boolean or not caller=any(callers)
   or not exists(select from amux.app_api_enrollments where environment_id=gateway and app_id=caller and role='caller')
   or not exists(select from amux.app_api_enrollments where environment_id=gateway and app_id=o.app_id and role='provider')) then
   -- Do not switch a populated static gateway to registry filtering implicitly.
   if not exists(select from amux.app_api_enrollments where environment_id=gateway)
    and exists(select from amux.app_api_stage_one_routes where environment_id=gateway and enabled) then
    raise exception using errcode='PT409',message='app_api_registry_migration_required';
   end if;
   -- Disabled Stage 1 routes may retain stale names. Never resurrect them.
   if not (before_state->>'enabled')::boolean then callers:='{}'; end if;
   foreach aid in array callers loop perform amux.app_api_operation_scope(gateway,aid,tid); end loop;
   perform amux.app_api_default_put_core(p_caller_user_id,gateway,o.app_id,route,version,
    jsonb_build_object('method',o.method,'path',o.path,'callerAppIds',array_append(array_remove(callers,caller),caller),'enabled',true),
    gen_random_uuid()::text,p_ciphertexts,caller);
  end if;
  if p_action in ('bind','grant') and not (before_state->>'bound')::boolean then
   insert into amux.app_api_operation_routes(operation_id,environment_id,route_id,binding_version)
    select op,gateway,route,coalesce(max(binding_version),0)+1 from amux.app_api_operation_routes where route_id=route;
  end if;

  -- A subtraction cannot provision anything or require a provider identity
  -- from a withdrawing caller. Never rewrite any surviving grants.
  if p_action='retire' or (p_action in ('revoke','withdraw') and caller=any(callers)) then
   if route is not null then
    select generation into generation_id from amux.app_api_enqueue(gateway,o.app_id,gen_random_uuid()::text);
    delete from amux.app_api_stage_one_route_callers where route_id=route and (p_action='retire' or caller_app_id=caller);
    update amux.app_api_stage_one_routes r set enabled=r.enabled and exists(
     select from amux.app_api_stage_one_route_callers where route_id=route),
     version=r.version+1,desired_generation=generation_id,updated_by=p_caller_user_id,updated_at=clock_timestamp()
     where r.id=route;
   end if;
   if p_action='retire' then
    update amux.app_api_operation_routes set retirement_generation=generation_id where operation_id=op and environment_id=gateway;
    update amux.app_api_operations set retiring_at=clock_timestamp(),
     retired_at=case when route is null then clock_timestamp() end where id=op;
   end if;
  end if;
  current_state:=amux.app_api_operation_view(op,gateway);
  insert into amux.app_api_operation_receipts(app_id,key,actor_user_id,payload_hash,before_view,after_view,action)
   values(p_app_id,idem,p_caller_user_id,fingerprint,before_state,current_state,p_action);
 else
  current_state:=before_state;
 end if;
 if own_access then
  return (current_state-array['bound','callerAppIds','enabled','routeId'])||jsonb_build_object('granted',
   (current_state->>'enabled')::boolean and (current_state->'callerAppIds') ? caller::text);
 end if;
 return current_state;
end $$;
revoke all on function amux.app_api_operation_core(uuid,text,uuid,jsonb,jsonb) from public,anon,authenticated,service_role;

-- Batch callers need only the transaction outcome. A single provider response
-- also includes the latest controller readback, once per HTTP request.
create function amux.app_api_operation(
 p_caller_user_id uuid,p_action text,p_app_id uuid,p_input jsonb,p_ciphertexts jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
declare current_state jsonb; status jsonb;
begin
 current_state:=amux.app_api_operation_core($1,$2,$3,$4,$5);
 if p_action in ('own','withdraw') then return current_state; end if;
 if current_state->>'routeId' is not null then
  select x into status from jsonb_array_elements(amux.app_api_default_list_routes(p_caller_user_id,p_app_id,(p_input->>'gatewayEnvironmentId')::uuid)) x
   where x->>'id'=current_state->>'routeId';
 end if;
 return current_state||jsonb_build_object('desiredGeneration',status->'desiredGeneration',
  'appliedGeneration',status->'appliedGeneration','preparationState',status->'preparationState');
end $$;

revoke all on function amux.app_api_operation_scope(uuid,uuid,uuid),amux.app_api_check_unmanaged(uuid,uuid,jsonb),
 amux.app_api_retirement_ack(),amux.app_api_operation_view(uuid,uuid) from public,anon,authenticated,service_role;
revoke all on function amux.app_api_operation(uuid,text,uuid,jsonb,jsonb),
 amux.app_api_stage_one_put_route(uuid,uuid,uuid,uuid,integer,jsonb,text,uuid[]),
 amux.app_api_default_put_route(uuid,uuid,uuid,uuid,integer,jsonb,text,jsonb) from public,anon,authenticated;
grant execute on function amux.app_api_operation(uuid,text,uuid,jsonb,jsonb),
 amux.app_api_stage_one_put_route(uuid,uuid,uuid,uuid,integer,jsonb,text,uuid[]),
 amux.app_api_default_put_route(uuid,uuid,uuid,uuid,integer,jsonb,text,jsonb) to service_role;

-- Confirmation is tied to both document and exact binding/caller snapshot.
create function amux.app_api_retirement_preview(doc uuid,op uuid,gateway uuid) returns text
language sql stable set search_path=pg_catalog,amux as $$
 select encode(sha256(convert_to(jsonb_build_array(doc,gateway,amux.app_api_operation_view(op,gateway))::text,'UTF8')),'hex');
$$;
revoke all on function amux.app_api_retirement_preview(uuid,uuid,uuid) from public,anon,authenticated,service_role;
create or replace function amux.app_api_catalog_diff(d amux.app_api_documents, gateway uuid, is_admin boolean)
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
  || case when is_admin and b.operation_id is null and o.retiring_at is null then
   jsonb_build_object('retirementPreview',amux.app_api_retirement_preview(d.id,o.id,gateway)) else '{}'::jsonb end
  order by o.path,o.method),'[]'::jsonb)
 from previous a full join proposed b using(operation_id)
 join amux.app_api_operations o on o.id=coalesce(a.operation_id,b.operation_id)
 cross join lateral (
  select count(*) n,coalesce(jsonb_agg(c.caller_app_id order by c.caller_app_id),'[]'::jsonb) ids
  from amux.app_api_stage_one_routes r join amux.app_api_stage_one_route_callers c on r.id=c.route_id
  where r.environment_id=gateway and r.target_app_id=d.app_id and r.team_id=d.team_id
    and r.method=o.method and r.path=o.path and r.enabled and o.retired_at is null
 ) impact;
$$;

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
 perform 1 from amux.actors x join amux.members m on m.id=x.id
  where x.team_id=p_team_id and x.user_id=p_caller_user_id and x.actor_type='member' and m.status='active' for share;
 if not found then raise exception using errcode='PT403',message='app_api_forbidden'; end if;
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
