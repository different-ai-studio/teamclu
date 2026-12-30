-- Shared reply replay guard. The loopback peer independently claims requests.
-- No timestamp in v1: keep claims across restarts and key rotations.
create table amux.app_api_b1_nonces (nonce uuid primary key);
alter table amux.app_api_b1_nonces enable row level security;
revoke all on amux.app_api_b1_nonces from public,anon,authenticated,service_role;
create function amux.app_api_b1_claim_nonce(p_nonce uuid) returns boolean
language plpgsql strict security definer set search_path=pg_catalog as $$
begin
 insert into amux.app_api_b1_nonces values(p_nonce) on conflict do nothing;
 return found;
end $$;

-- Only the trusted finish path can insert a receipt. Bind both physical IDs
-- atomically to the verified attempt. An activation pending LOGIN has no
-- serving pointer until B1 completes the original operation.
create function amux.app_api_b1_pin_origin() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 insert into amux.app_api_scoped_origins(app_environment_id,attempt_id,function_id,trigger_id,upstream_origin)
 select e.id,d.id,f.external_id,t.external_id,
   regexp_replace(case when o.state='succeeded' then a.fc_endpoint else o.snapshot->>'activation' end,'/$','')
 from amux.app_environments e
 join amux.app_environment_deployments d on d.environment_id=e.id and d.verified_id=new.attempt_id
   and d.id=new.attempt_id and d.release_id=new.release_id and d.status='succeeded'
 join amux.app_environment_operations o on o.id=new.operation_id and o.app_id=e.app_id and o.environment_id=e.id
   and o.attempt_id=d.id and o.kind='deploy' and o.generation=d.generation
 join amux.runtime_app(new.app_id,new.environment_id) a on a.id=e.app_id and a.fc_region='cn-hangzhou'
 join amux.app_environment_bindings f on f.environment_id=e.id and f.purpose='function'
   and f.external_id=new.receipt->>'functionId' and f.evidence->>'functionName'=a.fc_function_name
 join amux.app_environment_bindings t on t.environment_id=e.id and t.purpose='trigger'
 where e.id=new.environment_id and e.app_id=new.app_id and e.generation=d.generation
   and ((o.state='succeeded' and o.finished_at is not null and e.current_deployment_id=d.id and a.fc_status='live')
     or (o.state='deploying' and o.finished_at is null and e.current_deployment_id is null
       and o.snapshot ? 'restore' and o.snapshot ? 'activation'))
 on conflict(app_environment_id) do update set attempt_id=excluded.attempt_id,function_id=excluded.function_id,
   trigger_id=excluded.trigger_id,upstream_origin=excluded.upstream_origin;
 if not found then raise exception 'unverified_b1_origin' using errcode='55000'; end if;
 return new;
end $$;
revoke all on function amux.app_api_b1_pin_origin() from public,anon,authenticated,service_role;
create trigger b1_pin_origin after insert on amux.app_api_b1_receipts
 for each row execute function amux.app_api_b1_pin_origin();

-- One MVCC snapshot per read. Reconstruct the complete approved material from
-- the serving operation, never from a new edge, draft, or latest attempt.
create function amux.app_api_b1_serving(p_app uuid,p_environment uuid,p_gateway uuid) returns jsonb
language sql stable strict security definer set search_path=pg_catalog as $$
 select jsonb_build_object(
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
revoke all on function amux.app_api_b1_claim_nonce(uuid),amux.app_api_b1_serving(uuid,uuid,uuid)
 from public,anon,authenticated,service_role;
grant execute on function amux.app_api_b1_claim_nonce(uuid),amux.app_api_b1_serving(uuid,uuid,uuid) to service_role;
