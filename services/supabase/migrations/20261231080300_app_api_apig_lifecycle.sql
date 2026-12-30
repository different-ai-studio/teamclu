-- Keep the original B1 owner, callers, ACLs and lock order. The four-
-- argument admission path alone freezes an APIG intent. A Kong provider
-- identity remains mandatory for every non-APIG scope.
create or replace function amux.app_api_b1_check(p_app uuid,p_environment uuid,p_action text,p_operation uuid,
  p_failure_digest text,p_admit boolean)
returns boolean language plpgsql set search_path=pg_catalog as $$
declare
  o amux.app_environment_operations; edge amux.app_api_environment_edges;
  ids uuid[]; saved uuid[]; facts jsonb; batch jsonb:='{}'; s jsonb;
  c uuid; ce uuid; t uuid; te uuid; g uuid; caller jsonb; provider jsonb;
  revoked boolean:=false; bind_new boolean; apig boolean;
begin
  if p_action is distinct from 'deploy' or p_operation is null then return false; end if;
  select * into o from amux.app_environment_operations where id=p_operation and app_id=p_app
    and environment_id=p_environment and kind=p_action and (finished_at is null
      or (state='failed' and result_hash=p_failure_digest)) for update;
  if not found then return false; end if;
  saved:=array(select edge_id from amux.app_api_deploy_scopes where operation_id=o.id order by edge_id);
  bind_new:=cardinality(saved)=0;
  if bind_new and (not p_admit or o.state<>'reserved' or p_failure_digest is not null) then return false; end if;
  ids:=array(select id from amux.app_api_environment_edges where
    p_environment in (caller_app_environment_id,target_app_environment_id)
    and (revoked_at is null or id=any(saved)) order by id for share);
  if cardinality(ids)=0 or (not bind_new and ids<>saved) then return false; end if;
  if p_failure_digest is not null then
    if o.lease_until is not null or o.request_hash is null or not (o.snapshot ? 'sourcePin')
      or not exists(select from amux.app_environment_deployments d
        where d.environment_id=p_environment and d.id=o.attempt_id and d.generation=o.generation
          and d.actor_id=o.actor_id and d.release_id is not null and d.git_sha=o.source_sha
          and d.config_ref is not distinct from (o.snapshot->>'configRevision')
          and ((o.state='deploying' and o.finished_at is null and d.status='running' and d.finished_at is null)
            or (o.state='failed' and o.finished_at is not null and d.status='failed'
              and d.finished_at is not null and d.error_code='finish')) for update)
    then return false; end if;
  elsif o.state='deploying' then
    if o.lease_until is not null or o.request_hash is null or not exists(
      select from amux.app_environment_deployments d where d.environment_id=p_environment and d.id=o.attempt_id
      and d.generation=o.generation and d.status='running' and d.release_id is not null)
    then return false; end if;
  elsif o.lease_until is null or o.lease_until<=clock_timestamp() then return false;
  end if;
  s:=amux.read_environment_snapshot(o.actor_id,p_app,p_environment);
  if (s @> '{"effectiveRole":"admin","lifecycle":"active","protected":false,"frozen":false}'
    and s->>'generation'=o.generation::text and s->>'bindingRevision'=o.binding_revision::text) is not true
    or not exists(select from amux.app_environments where id=p_environment and latest_attempt_id=o.attempt_id
      and current_deployment_id is distinct from o.attempt_id) then return false; end if;

  for edge in select * from amux.app_api_environment_edges where id=any(ids) order by id loop
    apig:=exists(select from amux.app_api_apig_rules r where r.edge_id=edge.id
      and (r.gateway_environment_id,r.caller_environment_id,r.target_environment_id,r.method,r.path)
        =(edge.gateway_environment_id,edge.caller_app_environment_id,edge.target_app_environment_id,edge.method,edge.path));
    if apig=edge.scoped_projection then return false; end if;
    if edge.revoked_at is not null then
      if p_failure_digest is null or edge.current_request is not null or edge.confirmed_request is not null
        or o.finished_at<edge.revoked_at then return false; end if;
      revoked:=true;
    end if;
    c:=edge.caller_app_id; t:=edge.target_app_id; ce:=edge.caller_app_environment_id;
    te:=edge.target_app_environment_id; g:=edge.gateway_environment_id;
    if (p_app,p_environment) not in ((c,ce),(t,te)) or c=t
      or exists(select from amux.app_environment_operations where environment_id in (ce,te)
        and id<>o.id and finished_at is null)
      or exists(select from amux.environment_gateway_dependencies where app_id in (c,t))
      or exists(select from amux.app_environment_gateways h where h.app_id in (c,t)
        and not exists(select from amux.app_api_environment_edges x where x.id=any(ids)
          and x.gateway_environment_id=h.gateway_environment_id and (h.app_id,h.app_environment_id) in
            ((x.caller_app_id,x.caller_app_environment_id),(x.target_app_id,x.target_app_environment_id))))
    then return false; end if;
    caller:=amux.app_api_scoped_binding(g,c,ce,'caller');
    if apig then
      if not exists(select from amux.app_api_apig_rules r where r.edge_id=edge.id
        and r.reservation_id=(caller->>'reservationId')::uuid) then return false; end if;
      provider:=jsonb_build_object('mode','apig','gatewayEnvironmentId',g,'appEnvironmentId',te);
    else
      provider:=amux.app_api_scoped_binding(g,t,te,'provider');
    end if;
    -- An admitted worker whose peer was frozen lost its binding. Preserve
    -- B1's stale-fence response. A fresh admission still checks policy first.
    if not bind_new and (caller is null or provider is null) then return false; end if;
    facts:=amux.app_api_resolve_environment_edge(edge.actor_id,c,ce,t,te,edge.operation_id,edge.method,edge.path);
    if (facts->>'teamId',facts->>'gatewayEnvironmentId',facts->>'routeId',facts->>'bindingVersion')
       is distinct from (edge.team_id::text,g::text,edge.initial_scope->>'routeId',edge.initial_scope->>'bindingVersion')
      or array(select gateway_environment_id from amux.app_api_scoped_placements where app_id=c and app_environment_id=ce
        intersect select gateway_environment_id from amux.app_api_scoped_placements where app_id=t and app_environment_id=te)
        is distinct from array[g] then return false; end if;
    if caller is null or provider is null then return false; end if;
    facts:=facts||jsonb_build_object('grantActorId',edge.actor_id,'callerIdentity',caller,'providerIdentity',provider);
    if apig then facts:=facts||'{"mode":"apig"}'::jsonb; end if;
    if bind_new then
      batch:=batch||jsonb_build_object(edge.id::text,facts);
    elsif not exists(select from amux.app_api_deploy_scopes d where d.operation_id=o.id and d.edge_id=edge.id
      and (d.app_id,d.environment_id,d.gateway_environment_id,d.actor_id,d.generation,d.binding_revision,
        d.attempt_id,d.begin_hash,d.approved_scope)=(o.app_id,o.environment_id,g,o.actor_id,o.generation,
        o.binding_revision,o.attempt_id,o.begin_hash,facts)) then return false;
    end if;
  end loop;
  if bind_new then
    insert into amux.app_api_deploy_scopes(operation_id,app_id,environment_id,edge_id,gateway_environment_id,
      actor_id,generation,binding_revision,attempt_id,begin_hash,approved_scope)
      select o.id,o.app_id,o.environment_id,key::uuid,(value->>'gatewayEnvironmentId')::uuid,
        o.actor_id,o.generation,o.binding_revision,o.attempt_id,o.begin_hash,value from jsonb_each(batch);
  end if;
  -- A settled failure is replayable even when no grant was revoked.
  -- First-time unrevoked failures still go through the original fence.
  return (o.finished_at is not null and p_failure_digest is not null)
    or revoked=(p_failure_digest is not null);
end $$;
-- The caller receives target environment IDs. Only Cloud API can
-- resolve them to private hosts. Preserve pre-APIG B1 digests byte for byte.
create or replace function amux.app_api_b1_material(p_operation uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare
 o amux.app_environment_operations; m jsonb; b jsonb; k jsonb; item record;
 c jsonb:='[]'; p jsonb:='[]'; h text; targets jsonb; gateways jsonb:='[]';
begin
 select * into strict o from amux.app_environment_operations where id=p_operation and kind='deploy';
 select jsonb_build_object('teamId',a.team_id,'manifest',l.manifest,'manifestDigest',l.manifest_digest,
   'releaseId',l.id,'configRef',d.config_ref) into m
 from amux.app_environment_deployments d join amux.apps a on a.id=o.app_id
 join amux.app_releases l on l.id=d.release_id and l.app_id=o.app_id
 where d.id=o.attempt_id and d.environment_id=o.environment_id and d.generation=o.generation
   and d.actor_id=o.actor_id and d.git_sha=o.source_sha and d.artifact_digest=l.manifest#>>'{artifact,digest}'
   and d.config_ref is not distinct from (o.snapshot->>'configRevision')
   and l.manifest->'source'=o.snapshot->'sourcePin'
   and l.manifest_digest='sha256:'||encode(sha256(convert_to(l.manifest::text,'UTF8')),'hex');
 if m is null then raise exception 'stale_environment_operation' using errcode='55000'; end if;
 for item in
   select s.gateway_environment_id g, s.environment_id=e.caller_app_environment_id is_caller,
     case when s.environment_id=e.caller_app_environment_id then s.approved_scope->'callerIdentity'
       else s.approved_scope->'providerIdentity' end binding,
     coalesce(s.approved_scope->>'mode'='apig',false) apig,
     array_agg(distinct e.target_app_environment_id order by e.target_app_environment_id) destinations
   from amux.app_api_deploy_scopes s join amux.app_api_environment_edges e on e.id=s.edge_id
   where s.operation_id=o.id group by 1,2,3,4 order by 1,2,3,4
 loop
   if item.apig and not item.is_caller then
     if item.binding is distinct from jsonb_build_object('mode','apig','gatewayEnvironmentId',item.g,
       'appEnvironmentId',o.environment_id) then raise exception 'b1_binding_changed' using errcode='55000'; end if;
     gateways:=gateways||jsonb_build_array(item.g);
     continue;
   end if;
   b:=amux.app_api_scoped_binding(item.g,o.app_id,o.environment_id,
     case when item.is_caller then 'caller' else 'provider' end);
   if b is null or b is distinct from item.binding then
     raise exception 'b1_binding_changed' using errcode='55000';
   end if;
   if item.is_caller then
     select jsonb_build_object('id',id,'app_id',app_id,'app_environment_id',app_environment_id,'kind',kind,
       'ciphertext',ciphertext,'encryption_version',encryption_version,'credential_revision',credential_revision,
       'revoked_at',revoked_at) into k from amux.app_secrets where id=(b->>'secretId')::uuid and revoked_at is null
       and app_id=o.app_id and app_environment_id=o.environment_id and credential_revision=(b->>'revision')::integer;
     if item.apig then
       targets:=to_jsonb(item.destinations);
     else
       select jsonb_agg(gateway_host order by gateway_host) into targets from amux.app_api_scoped_placements
         where gateway_environment_id=item.g and app_environment_id=any(item.destinations);
     end if;
     if k is null or jsonb_array_length(targets) is distinct from cardinality(item.destinations)
       then raise exception 'b1_binding_changed' using errcode='55000'; end if;
     c:=c||jsonb_build_array(jsonb_build_object('binding',b,'secret',k,'targets',targets)||
       case when item.apig then '{"mode":"apig"}'::jsonb else '{}'::jsonb end);
   else
     k:=amux.app_api_scoped_public_key(item.g,o.app_id,o.environment_id);
     if k is null or not (k @> jsonb_build_object('keyId',b->'keyId','thumbprint',b->'thumbprint','reservationId',b->'reservationId'))
       then raise exception 'b1_binding_changed' using errcode='55000'; end if;
     p:=p||jsonb_build_array(jsonb_build_object('binding',b,'key',k));
   end if;
 end loop;
 if gateways<>'[]' then
   m:=m||jsonb_build_object('apigTargets',gateways);
   h:='sha256:'||encode(sha256(convert_to(jsonb_build_array(o.id,o.attempt_id,c,p,gateways)::text,'UTF8')),'hex');
 elsif c<>'[]' or p<>'[]' then
   h:='sha256:'||encode(sha256(convert_to(jsonb_build_array(o.id,o.attempt_id,c,p)::text,'UTF8')),'hex');
 end if;
 return m||jsonb_build_object('identityDigest',h,'callers',c,'providers',p);
end $$;

-- A caller delivery is valid for its original serving interval only. A
-- LOGIN activation can promote a receipt after finish. In that case the
-- first pointer change is the one that delivers the approved credential.
alter table amux.app_api_b1_receipts add column apig_delivery_epoch bigint;
create function amux.app_api_apig_pin_delivery() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select from amux.app_api_deploy_scopes where operation_id=new.operation_id
   and approved_scope->>'mode'='apig' and approved_scope->>'callerAppEnvironmentId'=new.environment_id::text)
 then
   select api_serving_epoch+(current_deployment_id is null)::integer into strict new.apig_delivery_epoch
     from amux.app_environments where id=new.environment_id and app_id=new.app_id
       and (current_deployment_id is null or current_deployment_id=new.attempt_id);
 end if;
 return new;
end $$;
revoke all on function amux.app_api_apig_pin_delivery() from public,anon,authenticated,service_role;
create trigger apig_pin_delivery before insert on amux.app_api_b1_receipts
 for each row execute function amux.app_api_apig_pin_delivery();

create or replace function amux.app_api_b1_serving(p_app uuid,p_environment uuid,p_gateway uuid) returns jsonb
language sql stable strict security definer set search_path=pg_catalog as $$
 select jsonb_build_object(
   'apiServingEpoch',e.api_serving_epoch::text,
   'snapshot',amux.read_environment_snapshot(o.actor_id,e.app_id,e.id),'latestAttemptId',e.latest_attempt_id,
   'deployment',jsonb_build_object('id',d.id,'verifiedId',d.verified_id,'environmentId',d.environment_id,
     'generation',d.generation::text,'gitSha',d.git_sha,'artifactDigest',d.artifact_digest,
     'configRef',d.config_ref,'releaseId',d.release_id),
   'operation',jsonb_build_object('appId',o.app_id,'appEnvironmentId',o.environment_id,'attemptId',o.attempt_id,
     'generation',o.generation::text,'source',o.snapshot->'sourcePin','releaseId',r.release_id),
   'material',material,'version',d.version,'receipt',r.receipt,'recovery',r.recovery,
   'scopedBindings',(select jsonb_agg(binding order by role) from (values
     ('caller',amux.app_api_scoped_binding(p_gateway,p_app,p_environment,'caller')),
     ('provider',amux.app_api_scoped_binding(p_gateway,p_app,p_environment,'provider'))) b(role,binding)
      where binding is not null),
   'initial',e.id=m.initial_environment_id,'account',f.account_id,'profile',a.infra_profile,
   'triggerId',origin.trigger_id,'upstreamOrigin',origin.upstream_origin,'slug',a.slug,'appCode',a.app_code,'environmentCode',e.code,
   'functionNamingMode',a.function_naming_mode,'fcFunctionName',a.fc_function_name)
 from amux.app_environments e
 join amux.app_environment_migrations m on m.app_id=e.app_id and m.phase='active'
 join amux.app_environment_deployments d on d.environment_id=e.id and d.verified_id=e.current_deployment_id
   and d.id=e.current_deployment_id and d.status='succeeded' and d.finished_at is not null
 join amux.app_environment_operations o on o.app_id=e.app_id and o.environment_id=e.id and o.attempt_id=d.id
   and o.kind='deploy' and o.state='succeeded' and o.finished_at is not null and o.generation=d.generation
   and o.snapshot->>'configRevision' is not distinct from d.config_ref and o.source_sha=d.git_sha
 join amux.app_api_b1_receipts r on r.attempt_id=d.id and r.operation_id=o.id and r.environment_id=e.id
   and r.app_id=e.app_id and r.release_id=d.release_id
   and (r.apig_delivery_epoch is null or r.apig_delivery_epoch=e.api_serving_epoch)
 join amux.app_releases l on l.id=d.release_id and l.app_id=e.app_id
   and l.manifest_digest='sha256:'||encode(sha256(convert_to(l.manifest::text,'UTF8')),'hex')
 join amux.runtime_app(p_app,p_environment) a on a.id=e.app_id and a.fc_region='cn-hangzhou' and a.fc_status='live'
 join amux.app_api_scoped_origins origin on origin.app_environment_id=e.id and origin.attempt_id=d.id
   and a.fc_endpoint in (origin.upstream_origin,origin.upstream_origin||'/')
 join amux.app_environment_bindings f on f.environment_id=e.id and f.purpose='function'
   and f.external_id=origin.function_id and f.external_id=r.receipt->>'functionId'
   and f.evidence->>'functionName'=a.fc_function_name
 join lateral amux.app_api_b1_material(o.id) material on material->>'identityDigest'=r.identity_digest
   and material->'manifest'=l.manifest and material->>'manifestDigest'=l.manifest_digest
 where e.id=p_environment and e.app_id=p_app and e.lifecycle='active' and not e.frozen and not e.protected
   and exists(select from amux.app_api_deploy_scopes s where s.operation_id=o.id and s.gateway_environment_id=p_gateway)
   and (select count(*)=3 and count(distinct b.purpose)=3 and bool_and((b.is_exclusive
     and b.account_id=f.account_id and b.region=a.fc_region and b.infra_profile is not distinct from a.infra_profile
     and b.subpath='' and b.resource_locator=b.purpose||':'||b.external_id and b.generation<=d.generation
     and case b.purpose when 'function' then b.external_id=origin.function_id
       when 'trigger' then b.external_id=origin.trigger_id when 'function_address' then b.external_id=a.fc_function_name end) is true)
     from amux.app_environment_bindings b where b.environment_id=e.id and b.purpose in ('function','trigger','function_address'))
$$;
-- The observer reads the configured numeric version from FC and compares
-- the function, marker, artifact and runtime environment with B1 serving.
-- Preserve that exact pin across retries, separately from mutable inventory.
create table amux.app_api_apig_versions (
  gateway_environment_id uuid not null references amux.app_api_apig_gateways,
  environment_id uuid not null,
  attempt_id uuid not null references amux.app_api_b1_receipts on delete cascade,
  serving_epoch bigint not null,
  binding_revision bigint not null,
  qualifier text not null check(qualifier ~ '^[1-9][0-9]{0,19}$'),
  primary key(gateway_environment_id,attempt_id)
);
alter table amux.app_api_apig_versions enable row level security;
revoke all on amux.app_api_apig_versions from public,anon,authenticated,service_role;

create function amux.app_api_apig_verified(p_gateway uuid,p_environment uuid,p_attempt uuid,
 p_qualifier text,p_epoch bigint,p_binding_revision bigint)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare app uuid; serving jsonb;
begin
 if (p_qualifier ~ '^[1-9][0-9]{0,19}$') is not true then return false; end if;
 select app_id into app from amux.app_environments where id=p_environment;
 if not found then return false; end if;
 perform amux.lock_environment_snapshots(array[app],array[p_environment]);
 serving:=amux.app_api_b1_serving(app,p_environment,p_gateway);
 if (serving#>>'{deployment,id}'=p_attempt::text and serving->>'apiServingEpoch'=p_epoch::text
   and serving#>>'{snapshot,bindingRevision}'=p_binding_revision::text
   and serving#>'{material,apigTargets}' ? p_gateway::text
   and exists(select from amux.app_api_apig_gateways where gateway_environment_id=p_gateway
     and account_id=serving->>'account')
   and not exists(select from amux.app_environment_operations where environment_id=p_environment
     and finished_at is null)) is not true then return false; end if;
 insert into amux.app_api_apig_versions as v values(p_gateway,p_environment,p_attempt,p_epoch,p_binding_revision,p_qualifier)
 on conflict(gateway_environment_id,attempt_id) do update set serving_epoch=excluded.serving_epoch,
   binding_revision=excluded.binding_revision where v.qualifier=excluded.qualifier and v.environment_id=excluded.environment_id;
 return found;
exception when sqlstate 'PT404' or sqlstate '55000' then return false;
end $$;
revoke all on function amux.app_api_apig_verified(uuid,uuid,uuid,text,bigint,bigint) from public,anon,authenticated;
grant execute on function amux.app_api_apig_verified(uuid,uuid,uuid,text,bigint,bigint) to service_role;

-- The caller approved the destination, not a reusable grant. The same
-- delivery can support a fresh edge to that destination with the same
-- credential. Provider material does not depend on the caller list.
create function amux.app_api_apig_qualifier(e amux.app_api_environment_edges,b jsonb)
returns text language plpgsql stable set search_path=pg_catalog as $$
declare c jsonb; t jsonb;
begin
 if exists(select from amux.app_environment_operations where finished_at is null
   and environment_id in (e.caller_app_environment_id,e.target_app_environment_id)) then return null; end if;
 c:=amux.app_api_b1_serving(e.caller_app_id,e.caller_app_environment_id,e.gateway_environment_id);
 t:=amux.app_api_b1_serving(e.target_app_id,e.target_app_environment_id,e.gateway_environment_id);
 if (t#>'{material,apigTargets}' ? e.gateway_environment_id::text
   and exists(select from jsonb_array_elements(c#>'{material,callers}') item where item->>'mode'='apig'
     and item->'binding'=b and item->'targets' ? e.target_app_environment_id::text)) is not true
 then return null; end if;
 return (select qualifier from amux.app_api_apig_versions v where v.gateway_environment_id=e.gateway_environment_id
   and v.environment_id=e.target_app_environment_id and v.attempt_id=(t#>>'{deployment,id}')::uuid
   and v.serving_epoch=(t->>'apiServingEpoch')::bigint and v.binding_revision=(t#>>'{snapshot,bindingRevision}')::bigint);
exception when sqlstate '55000' then return null;
end $$;
revoke all on function amux.app_api_apig_qualifier(amux.app_api_environment_edges,jsonb)
 from public,anon,authenticated,service_role;

create or replace function amux.app_api_apig_context(e amux.app_api_environment_edges)
returns jsonb language plpgsql set search_path=pg_catalog as $$
declare s jsonb; b jsonb; placements jsonb; qualifier text;
begin
  if e.revoked_at is not null or e.scoped_projection then return null; end if;
  -- Candidate policy may lag current placement. Validate the live unique
  -- intersection too, without bootstrapping new policy in an ACK.
  placements:=amux.app_api_scoped_placement(e.actor_id,e.caller_app_id,e.caller_app_environment_id,
    e.target_app_id,e.target_app_environment_id,e.operation_id,e.method,e.path);
  if (placements#>'{caller,gatewayEnvironmentIds}' ? e.gateway_environment_id::text
      and placements#>'{target,gatewayEnvironmentIds}' ? e.gateway_environment_id::text) is not true
    then return null; end if;
  s:=amux.app_api_resolve_environment_edge(e.actor_id,e.caller_app_id,e.caller_app_environment_id,
    e.target_app_id,e.target_app_environment_id,e.operation_id,e.method,e.path);
  if (s->>'gatewayEnvironmentId',s->>'teamId',s->>'routeId',s->>'bindingVersion') is distinct from
     (e.gateway_environment_id::text,e.team_id::text,e.initial_scope->>'routeId',e.initial_scope->>'bindingVersion')
    or s->>'callerDeploymentId' is null or s->>'targetDeploymentId' is null then return null; end if;
  b:=amux.app_api_scoped_binding(e.gateway_environment_id,e.caller_app_id,e.caller_app_environment_id,'caller');
  if not exists(select from amux.app_api_apig_rules where edge_id=e.id
      and reservation_id=(b->>'reservationId')::uuid) then return null; end if;
  -- APIG uses current placement and the caller binding, never a Kong provider enrollment.
  qualifier:=amux.app_api_apig_qualifier(e,b);
  if qualifier is null then return null; end if;
  return s||jsonb_build_object('apigReady',true,'apigQualifier',qualifier,'callerIdentity',b,
    'callerEpoch',(select api_serving_epoch from amux.app_environments where id=e.caller_app_environment_id),
    'targetEpoch',(select api_serving_epoch from amux.app_environments where id=e.target_app_environment_id));
exception when sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' then return null;
end $$;

create or replace function amux.app_api_apig_material(p_job uuid,p_revision bigint,p_lease uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
begin
  if not amux.app_api_apig_current(p_job,p_revision,p_lease) then return null; end if;
  return (
    select jsonb_build_object(
      'secret',jsonb_build_object('id',s.id,'app_id',s.app_id,'app_environment_id',s.app_environment_id,
        'kind',s.kind,'credential_revision',s.credential_revision,'revoked_at',s.revoked_at,
        'encryption_version',s.encryption_version,'ciphertext',s.ciphertext),
      'backend',jsonb_build_object('accountId',f.account_id,'region',f.region,
        'functionName',f.evidence->>'functionName','qualifier',j.context->>'apigQualifier',
        'deploymentId',d.id,'appEnvironmentId',d.environment_id,'appId',e.target_app_id,'teamId',e.team_id))
    from amux.app_api_apig_jobs j
    join amux.app_api_environment_edges e on e.id=j.edge_id
    join amux.app_secrets s on s.id=(j.context#>>'{callerIdentity,secretId}')::uuid
      and s.app_id=e.caller_app_id and s.app_environment_id=e.caller_app_environment_id
      and s.revoked_at is null and s.encryption_version=2
      and s.credential_revision=(j.context#>>'{callerIdentity,revision}')::integer
    join amux.app_environment_deployments d on d.id=(j.context->>'targetDeploymentId')::uuid
      and d.environment_id=e.target_app_environment_id and d.status='succeeded'
    join amux.app_environment_bindings f on f.environment_id=d.environment_id
      and f.purpose='function' and f.manager='platform' and f.is_exclusive and f.external_id is not null
      and j.context->>'apigQualifier' is not null
    where j.id=p_job and not j.withdrawal
      and (select count(*) from amux.app_environment_bindings b
           where b.environment_id=d.environment_id and b.purpose='function')=1
  );
end $$;

-- Rotation keeps earlier publications for audit. A delayed readback
-- always follows the particular interrupted write that scheduled it.
alter table amux.app_api_apig_jobs add column recheck_source_id uuid
  references amux.app_api_apig_jobs(id) check(recheck_source_id is null or withdrawal);

create or replace function amux.app_api_apig_next(p_gateway uuid,p_owner text,p_seconds integer)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare prior record; result jsonb; candidate record; e amux.app_api_environment_edges; s jsonb;
begin
  select due.id,due.edge_id,due.recheck_after,due.withdrawal,g.id source_id,w.id withdrawal_id
    into prior from amux.app_api_apig_jobs due
    join amux.app_api_apig_jobs g on g.id=coalesce(due.recheck_source_id,due.id)
      and g.edge_id=due.edge_id and not g.withdrawal and g.state='superseded'
    join amux.app_api_apig_rules r on r.edge_id=due.edge_id
    join amux.app_api_apig_jobs w on w.edge_id=r.edge_id and w.generation=r.revision
      and w.withdrawal and w.state='succeeded' and (not due.withdrawal or due.id=w.id)
    where due.environment_id=p_gateway and due.recheck_after<=clock_timestamp()
    order by due.recheck_after,due.id limit 1;
  if found then
    perform amux.app_api_lock_environment_edge(prior.edge_id);
    -- A competing poll may already have scheduled a new withdrawal lease.
    -- Never consume the interrupted write's barrier before repair succeeds.
    perform from amux.app_api_apig_jobs due join amux.app_api_apig_jobs w on w.id=prior.withdrawal_id
      where due.id=prior.id and due.recheck_after=prior.recheck_after and w.state='succeeded'
      for update of due,w;
    if found then
      if amux.app_api_apig_repair(prior.source_id) then
        update amux.app_api_apig_jobs set recheck_after=null where id=prior.id and not withdrawal;
        update amux.app_api_apig_jobs set recheck_after=clock_timestamp()+interval '1 hour',
          recheck_source_id=prior.source_id where id=prior.withdrawal_id;
      elsif prior.withdrawal then
        -- A newer active grant ends periodic cleanup for the old intent.
        update amux.app_api_apig_jobs set recheck_after=null where id=prior.withdrawal_id;
      end if;
    end if;
  end if;
  result:=amux.app_api_apig_claim(p_gateway,p_owner,p_seconds);
  if result is not null then return result; end if;

  -- Reconcile only current grant intents, including successful jobs whose
  -- serving deployment changed. Release locks on every skipped candidate.
  for candidate in select j.id,j.edge_id,j.generation from amux.app_api_apig_jobs j
      join amux.app_api_apig_rules r on r.edge_id=j.edge_id and r.revision=j.generation
      where j.environment_id=p_gateway and not j.withdrawal and
        (j.state in ('queued','succeeded') or j.state='running' and j.lease_until<=clock_timestamp())
      order by j.created_at,j.id loop
    begin
      e:=amux.app_api_lock_environment_edge(candidate.edge_id);
      s:=amux.app_api_apig_context(e);
      if s is null then raise no_data_found; end if;
      update amux.app_api_apig_jobs set state='queued',context=s,lease_until=null,lease_token=null,lease_owner=null,
        interrupted=interrupted or state='running',acknowledged_at=null,publisher_snapshot_hash=null
        where id=candidate.id and generation=candidate.generation and context is distinct from s
          and (state in ('queued','succeeded') or state='running' and lease_until<=clock_timestamp());
      if not found then raise no_data_found; end if;
      return amux.app_api_apig_claim(p_gateway,p_owner,p_seconds);
    exception when no_data_found then null;
    end;
  end loop;
  return null;
end $$;
