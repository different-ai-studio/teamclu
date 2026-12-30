-- Provider acceptance precedes any grant. Use the same B1 evidence as
-- caller delivery, with a second eligibility path through the platform's
-- private placement and registered APIG account. Do not synthesize scopes.
create or replace function amux.app_api_b1_serving(p_app uuid,p_environment uuid,p_gateway uuid) returns jsonb
language sql stable strict security definer set search_path=pg_catalog as $$
 select jsonb_build_object(
   'originGatewayEnvironmentId',g.gateway_environment_id,'usesAppCodeDomain',a.uses_app_code_domain,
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
 left join (amux.app_api_scoped_placements p join amux.app_api_apig_gateways g using(gateway_environment_id))
   on p.app_id=e.app_id and p.app_environment_id=e.id and p.gateway_environment_id=p_gateway
     and g.account_id=f.account_id and g.region=a.fc_region and material ? 'originSecret'
 where e.id=p_environment and e.app_id=p_app and e.lifecycle='active' and not e.frozen and not e.protected
   and (g.gateway_environment_id is not null or exists(
     select from amux.app_api_deploy_scopes s where s.operation_id=o.id and s.gateway_environment_id=p_gateway))
   and (select count(*)=3 and count(distinct b.purpose)=3 and bool_and((b.is_exclusive
     and b.account_id=f.account_id and b.region=a.fc_region and b.infra_profile is not distinct from a.infra_profile
     and b.subpath='' and b.resource_locator=b.purpose||':'||b.external_id and b.generation<=d.generation
     and case b.purpose when 'function' then b.external_id=origin.function_id
       when 'trigger' then b.external_id=origin.trigger_id when 'function_address' then b.external_id=a.fc_function_name end) is true)
     from amux.app_environment_bindings b where b.environment_id=e.id and b.purpose in ('function','trigger','function_address'))
$$;
-- Nonsecret physical identity for leases and route references. A staged
-- reset is not evidence for a different, still-serving deployment.
create function amux.app_api_origin_binding(p_app uuid,p_environment uuid,p_gateway uuid)
returns jsonb language plpgsql stable strict set search_path=pg_catalog as $$
declare live jsonb; k jsonb;
begin
 if exists(select from amux.app_environment_operations where environment_id=p_environment and finished_at is null)
   then return null; end if;
 live:=amux.app_api_b1_serving(p_app,p_environment,p_gateway);
 k:=live#>'{material,originSecret}';
 if live->>'originGatewayEnvironmentId' is distinct from p_gateway::text
    or not exists(select from amux.app_secrets where id=(k->>'id')::uuid
      and app_id=p_app and app_environment_id=p_environment and kind='app_api_origin_key'
      and credential_revision=(k->>'credential_revision')::integer and revoked_at is null)
 then return null; end if;
 return jsonb_build_object(
   'appId',p_app,'appEnvironmentId',p_environment,'attemptId',live#>>'{deployment,id}',
   'secretId',k->'id','credentialRevision',k->'credential_revision','specVersion',1,
   'servingEpoch',live->>'apiServingEpoch','bindingRevision',live#>>'{snapshot,bindingRevision}',
   'functionId',live#>>'{receipt,functionId}','functionName',live->>'fcFunctionName',
   'triggerId',live->>'triggerId','endpoint',live->>'upstreamOrigin',
   'appCode',live->'appCode','usesAppCodeDomain',live->'usesAppCodeDomain');
exception when sqlstate '55000' or sqlstate 'PT404' or sqlstate 'PT409' then return null;
end $$;
revoke all on function amux.app_api_origin_binding(uuid,uuid,uuid) from public,anon,authenticated,service_role;
