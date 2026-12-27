-- The existing snapshot, prepare, renew and finish all hash this exact source.
-- Leave the static payload byte-for-byte unchanged before registry enrollment.
create or replace function amux.app_api_stage_one_publisher_source(p_environment_id uuid,p_generation bigint)
returns jsonb language sql stable security definer set search_path=pg_catalog,amux as $$
  -- Lifecycle and route edits serialize on the environment. Non-locking App
  -- reads here avoid reversing their App-before-environment lock order. All
  -- grants, live deploy receipts and exact secret rows use one MVCC snapshot.
  with registry as (
    select exists(select from amux.app_api_enrollments where environment_id=p_environment_id) active
  ), eligible_targets as (
    select r.id,r.team_id,r.target_app_id,b.fc_endpoint,r.method,r.path,k.key_id,k.public_key_pem,k.revision,
      case when (select active from registry) then jsonb_build_object(
        'appCode',b.app_code,'attemptId',k.deployed_attempt_id,'functionName',b.fc_function_name,
        'appRevision',b.deployed_revision,'thumbprint',d.public_key_thumbprint) else '{}'::jsonb end binding
    from amux.app_api_stage_one_routes r
    join amux.apps b on b.id=r.target_app_id and b.team_id=r.team_id
    join amux.app_api_signing_keys k on k.environment_id=r.environment_id and k.app_id=b.id and k.team_id=b.team_id
    left join amux.app_api_enrollments provider on provider.environment_id=r.environment_id
      and provider.team_id=b.team_id and provider.app_id=b.id and provider.role='provider'
    left join amux.app_api_stage_one_deploy_receipts d on d.attempt_id=k.deployed_attempt_id
      and d.app_id=b.id and d.environment_id=r.environment_id and d.team_id=b.team_id and d.function_name=b.fc_function_name
      and d.app_revision=b.deployed_revision and d.build_revision=b.deployed_revision
      and d.signing_key_id=k.key_id and d.signing_key_revision=k.revision
    where (not (select active from registry) or (provider.state='ready' and provider.attempt_id=d.attempt_id
      and d.public_key_thumbprint=provider.thumbprint and provider.guard_status in ('probe_passed','risk_accepted')
      and b.deploy_token is null and b.undeploy_operation is null and amux.app_api_registry_allowed(r.environment_id,b.id,array[b.team_id])))
      and r.environment_id=p_environment_id and r.enabled and r.desired_generation<=p_generation
      and b.fc_status='live' and nullif(btrim(b.fc_endpoint),'') is not null and nullif(btrim(b.deployed_revision),'') is not null
      and k.deployed_app_revision=b.deployed_revision and k.revision=1 and k.deployed_revision=k.revision
      and k.key_id=b.id::text||'-v1' and length(k.public_key_pem)<=4096
  ), grants as (
    select tgt.id as route_id, c.id, c.environment_id, c.team_id, c.app_id, c.username, c.credential_revision, c.secret_kind,
      s.ciphertext,c.deployed_attempt_id
    from eligible_targets tgt
    join amux.app_api_stage_one_route_callers g on g.route_id=tgt.id and g.team_id=tgt.team_id
    join amux.apps a on a.id=g.caller_app_id and a.team_id=g.team_id
    join amux.app_api_callers c on c.environment_id=p_environment_id and c.app_id=a.id and c.team_id=a.team_id
    join amux.app_secrets s on s.app_id=a.id and s.kind=c.secret_kind
    join amux.app_api_stage_one_deploy_receipts d
      on d.attempt_id=c.deployed_attempt_id and d.environment_id=c.environment_id and d.app_id=a.id and d.team_id=a.team_id
      and d.app_revision=a.deployed_revision and d.function_name=a.fc_function_name
      and d.caller_id=c.id and d.caller_revision=c.credential_revision
      and d.caller_ciphertext_hash=case when length(s.ciphertext)<=1500 then encode(sha256(convert_to(s.ciphertext,'UTF8')),'hex') end
    where (not (select active from registry) or (a.deploy_token is null and a.undeploy_operation is null
      and amux.app_api_registry_allowed(p_environment_id,a.id,array[a.team_id]) and exists(
        select from amux.app_api_enrollments caller where caller.environment_id=p_environment_id
         and caller.app_id=a.id and caller.team_id=a.team_id and caller.role='caller' and caller.state='ready'
         and caller.attempt_id=c.deployed_attempt_id)))
      and a.fc_status='live' and nullif(btrim(a.fc_endpoint),'') is not null and nullif(btrim(a.deployed_revision),'') is not null
      and c.deployed_app_revision=a.deployed_revision and c.credential_revision=1 and c.deployed_revision=c.credential_revision
      and c.username='app-'||c.id::text
      and c.secret_kind='app_api_caller:'||p_environment_id::text||':'||a.id::text||':v1'
  )
  select jsonb_build_object(
    'routes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'teamId',t.team_id,'targetAppId',t.target_app_id,'fcEndpoint',t.fc_endpoint,'method',t.method,'path',t.path,
        'keyId',t.key_id,'publicKeyPem',t.public_key_pem,'keyRevision',t.revision,'callerAppIds',g.callers
      ) || t.binding order by t.team_id,t.target_app_id,t.method,t.path)
      from eligible_targets t
      join (select route_id,jsonb_agg(app_id order by app_id) callers from grants group by route_id) g on g.route_id=t.id
    ),'[]'::jsonb),
    'callers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id',g.id,'environmentId',g.environment_id,'teamId',g.team_id,'appId',g.app_id,'username',g.username,
        'credentialRevision',g.credential_revision,'secretKind',g.secret_kind,'ciphertext',g.ciphertext
      ) || case when (select active from registry) then jsonb_build_object('attemptId',g.deployed_attempt_id)
                 else '{}'::jsonb end order by g.app_id)
      from (select distinct on (app_id) * from grants order by app_id,route_id) g
    ),'[]'::jsonb)
  );
$$;

-- Registry inventory is a public-metadata projection of the fenced source.
-- A stale generation is a failed read (NULL), distinct from an empty inventory.
create or replace function amux.app_api_registry(p_environment_id uuid,p_generation bigint)
returns jsonb language sql stable security definer set search_path=pg_catalog,amux as $$
 select (select coalesce(jsonb_agg(binding||jsonb_build_object('callerAppIds',callers)
    order by binding->>'targetAppId'),'[]'::jsonb)
  from (
   select t-array['method','path','callerAppIds','publicKeyPem','keyRevision'] binding,
    jsonb_agg(distinct caller order by caller) callers
   from jsonb_array_elements(amux.app_api_stage_one_publisher_source(e.id,e.generation)->'routes') t
   cross join lateral jsonb_array_elements(t->'callerAppIds') caller
   where t ? 'attemptId'
   group by 1
  ) grouped)
 from amux.app_api_environments e where e.id=p_environment_id and (p_generation is null or e.generation=p_generation);
$$;

-- Bind the entire target to the last actual direct publication. Exclude the
-- global generation so unrelated targets can reconcile independently.
alter table amux.app_api_direct_routes add column if not exists target_hash bytea;
create or replace function amux.app_api_target_hash(source jsonb,target uuid)
returns bytea language sql immutable strict set search_path=pg_catalog,amux as $$
 with routes as (
  select t from jsonb_array_elements(source->'routes') t where t->>'targetAppId'=target::text
 )
 select sha256(convert_to(jsonb_build_array(
  (select jsonb_agg(t order by t->>'method',t->>'path') from routes),
  (select jsonb_agg(c order by c->>'appId') from jsonb_array_elements(source->'callers') c
    where exists(select from routes where t->'callerAppIds' ? (c->>'appId')))
 )::text,'UTF8'));
$$;

create or replace function amux.app_api_record_target_hash() returns trigger
language plpgsql security definer set search_path=pg_catalog,amux as $$
declare source jsonb;
begin
 source:=amux.app_api_stage_one_publisher_source(new.environment_id,new.generation);
 if not exists(select from amux.app_api_enrollments where environment_id=new.environment_id) then return new;end if;
 -- A complete ACK must match every method/path and the sorted caller set.
 -- A partial write or extra target must roll back the entire release.
 if exists(
  select from (select d.* from amux.app_api_direct_routes d
   where d.environment_id=new.environment_id and d.generation=new.generation) actual
  full join jsonb_array_elements(source->'routes') t on actual.target_app_id=(t->>'targetAppId')::uuid
   and actual.method=t->>'method' and actual.path=t->>'path'
  where actual.target_app_id is null or t is null
   or actual.callers_hash is distinct from sha256(convert_to((t->'callerAppIds')::text,'UTF8'))
 ) then raise exception 'registry publication does not match desired route set';end if;
 with targets as materialized (
  select id,amux.app_api_target_hash(source,id) digest from (
   select distinct target_app_id id from amux.app_api_direct_routes
    where environment_id=new.environment_id and generation=new.generation
  ) ids
 )
 update amux.app_api_direct_routes d set target_hash=t.digest from targets t
  where d.environment_id=new.environment_id and d.generation=new.generation and d.target_app_id=t.id;
 return new;
end $$;
create or replace trigger app_api_record_target_hash after update of direct_routes_hash on amux.app_api_gateway_releases
 for each row when (new.direct_routes_hash is not null) execute function amux.app_api_record_target_hash();

create or replace function amux.app_api_registry_can_refresh(
 p_environment_id uuid,p_target_app_id uuid,p_attempt_id uuid,p_fc_endpoint text,p_app_code text,p_caller_app_ids uuid[])
returns boolean language sql stable security definer set search_path=pg_catalog,amux as $$
 with current_source as materialized (
  select e.id,e.applied_generation,amux.app_api_stage_one_publisher_source(e.id,e.generation) payload
  from amux.app_api_environments e
  join amux.app_api_gateway_releases g on g.environment_id=e.id and g.generation=e.applied_generation
   and g.publisher_instance='cloud-api-direct-v1' and g.direct_routes_hash is not null
  join amux.app_api_jobs j on j.id=g.job_id and j.environment_id=e.id and j.generation=g.generation
   and j.state='succeeded' and j.publisher_snapshot_hash=g.snapshot_hash and j.publisher_ack_lease_fingerprint is not null
  where e.id=p_environment_id and e.direct_write_hash is null
 ), routes as materialized (
  select t from current_source s cross join lateral jsonb_array_elements(s.payload->'routes') t
   where t->>'targetAppId'=p_target_app_id::text
 )
 select exists(select from current_source s
  where exists(select from routes where t->>'attemptId'=p_attempt_id::text and t->>'appCode'=p_app_code and t->>'fcEndpoint'=p_fc_endpoint)
   and (select array_agg(distinct c::uuid order by c::uuid) from routes cross join lateral jsonb_array_elements_text(t->'callerAppIds') c)
       =(select array_agg(c order by c) from unnest(p_caller_app_ids) c)
   and (select count(*) from routes)=(select count(*) from amux.app_api_direct_routes d
      where d.environment_id=s.id and d.generation=s.applied_generation and d.target_app_id=p_target_app_id)
   and not exists(select from routes where not exists(
     select from amux.app_api_direct_routes d where d.environment_id=s.id and d.generation=s.applied_generation
      and d.target_app_id=p_target_app_id and d.method=t->>'method' and d.path=t->>'path'
      and d.callers_hash=sha256(convert_to((t->'callerAppIds')::text,'UTF8'))
      and d.target_hash=amux.app_api_target_hash(s.payload,p_target_app_id)))
 );
$$;
revoke all on function amux.app_api_registry(uuid,bigint),amux.app_api_target_hash(jsonb,uuid),
 amux.app_api_record_target_hash(),amux.app_api_registry_can_refresh(uuid,uuid,uuid,text,text,uuid[])
 from public,anon,authenticated,service_role;
grant execute on function amux.app_api_registry(uuid,bigint),amux.app_api_registry_can_refresh(uuid,uuid,uuid,text,text,uuid[])
 to service_role;

-- A completed Admin request does not prove that the *generation* was
-- acknowledged. Tombstone every changed target before the first write.
-- Even if desired state later returns to its old value, only direct_finish
-- can replace this evidence. Do not disturb targets with identical inputs.
create or replace function amux.app_api_fence_changed_targets() returns trigger
language plpgsql security definer set search_path=pg_catalog,amux as $$
declare source jsonb;
begin
 source:=amux.app_api_stage_one_publisher_source(new.id,new.generation);
 with targets as materialized (
  select id,amux.app_api_target_hash(source,id) digest from (
   select distinct target_app_id id from amux.app_api_direct_routes
    where environment_id=new.id and generation=new.applied_generation and target_hash is not null
  ) ids
 )
 update amux.app_api_direct_routes d set target_hash=null from targets t
  where d.environment_id=new.id and d.generation=new.applied_generation and d.target_app_id=t.id
   and d.target_hash is distinct from t.digest;
 return new;
end $$;
revoke all on function amux.app_api_fence_changed_targets() from public,anon,authenticated,service_role;
create or replace trigger app_api_fence_changed_targets after update of direct_write_hash on amux.app_api_environments
 for each row when (old.direct_write_hash is null and new.direct_write_hash is not null)
 execute function amux.app_api_fence_changed_targets();
