-- FC compares two short-lived snapshots around its management-plane read.
-- Never hold locks across that read or expose this internal envelope to clients.
create or replace function amux.app_api_entry_evidence(p_caller_user_id uuid,p_app_id uuid,p_environment_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux set timezone='UTC' as $$
declare
 a amux.apps;
 m amux.app_environment_migrations;
 e amux.app_environments;
 cutover jsonb;
 reserved boolean;
 guard text;
 permissions jsonb;
 proof jsonb;
begin
 select * into a from amux.apps where id=p_app_id for share;
 if not found or not exists(select from amux.actors where team_id=a.team_id and user_id=p_caller_user_id)
   or not amux.app_api_registry_allowed(p_environment_id,a.id,array[a.team_id]) then
   raise exception using errcode='PT404',message='app_api_not_found';
 end if;
 perform amux.app_api_stage_one_lock_admin(a.id,p_caller_user_id);
 perform amux.app_api_operation_scope(p_environment_id,a.id,a.team_id);

 -- Row versions detect removal and restoration of the same administrative grant.
 select jsonb_build_array(x.id,x.xmin,member.xmin,t.xmin,l.xmin,
   (select d.xmin from amux.app_delegations d where d.delegate_user_id=p_caller_user_id
      and d.principal_user_id=a.created_by_user_id),
   (select jsonb_agg(jsonb_build_array(g.id,g.level,g.xmin,d.xmin) order by g.id)
    from amux.app_grants g left join amux.app_delegations d
      on d.delegate_user_id=p_caller_user_id and d.principal_user_id=g.principal_user_id
    where g.app_id=a.id and (g.principal_user_id=p_caller_user_id or d.principal_user_id is not null)))
 into strict permissions
 from amux.actors x join amux.members member on member.id=x.id
 join amux.teams t on t.id=x.team_id join amux.app_links l on l.team_id=t.id and l.app_id=a.id
 where x.team_id=a.team_id and x.user_id=p_caller_user_id and x.actor_type='member' and member.status='active';

 -- Shadow writes can already carry the immutable initial ID. Only active
 -- cutovers change the entry read by FC. Neither default resolves identity.
 select * into m from amux.app_environment_migrations where app_id=a.id;
 select * into e from amux.app_environments where app_id=a.id and id=m.initial_environment_id;
 cutover:=amux.app_environment_cutover(a.id);
 if a.multi_environment_enabled_at is not null or (cutover->>'frozen')::boolean
   or exists(select from amux.app_environments where app_id=a.id and id is distinct from m.initial_environment_id)
   or (m.app_id is null and (a.default_environment_id is not null or a.default_work_environment_id is not null))
   or (coalesce(m.phase,'legacy')<>'active' and a.function_naming_mode='environment_code')
   or (m.app_id is not null and e.lifecycle is distinct from 'active')
   or (m.phase='active' and cutover is null)
   or (cutover is not null and row(cutover->>'phase',(cutover->>'initialId')::uuid,(cutover->>'generation')::bigint)
       is distinct from row(m.phase,e.id,m.cutover_generation)) then
   raise exception using errcode='PT409',message='app_api_ambiguous_environment';
 end if;

 reserved:=amux.app_api_internal_namespace_reserved(a.id);
 -- Keep the receipt and binding witnesses in the fingerprint even when
 -- incomplete. A verified artifact alone is never a successful guard probe.
 select case when a.fc_status='live' and nullif(btrim(a.fc_endpoint),'') is not null
   and a.deploy_token is null and a.undeploy_operation is null and a.deploy_attempt_id=p.attempt_id
   and p.state<>'suspended' and p.revision=k.revision and p.attempt_id=k.deployed_attempt_id
   and d.function_name=a.fc_function_name and d.app_revision=a.deployed_revision and d.build_revision=a.deployed_revision
   and d.signing_key_id=k.key_id and d.signing_key_revision=k.revision and d.public_key_thumbprint=p.thumbprint
   and p.app_environment_id is not distinct from k.app_environment_id
   and p.app_environment_id is not distinct from d.app_environment_id
   and p.app_environment_id is not distinct from e.id
   and (m.phase is distinct from 'active' or (
     e.current_deployment_id=e.latest_attempt_id
     -- Staging scopes legacy attempts to this App. Subsequent deployments
     -- use the attempt itself as the PK and store the revision in source_ref.
     and ((dep.generation=0 and dep.source_ref=p.attempt_id::text
          and dep.id=amux.shadow_deployment_id(a.id,dep.source_ref)
          and dep.idempotency_key='shadow:'||dep.source_ref
          and coalesce(dep.artifact_digest,dep.git_sha)=a.deployed_revision)
       or (dep.generation>0 and dep.id=p.attempt_id and dep.idempotency_key=p.attempt_id::text
          and dep.source_ref=a.deployed_revision))
     and addr.external_id=a.fc_function_name and addr.account_id=b.account_id and addr.region=b.region
     and addr.infra_profile is not distinct from b.infra_profile and addr.is_exclusive
     and b.external_id=d.provider_function_id and b.region=a.fc_region
     and b.infra_profile is not distinct from a.infra_profile and b.evidence->>'functionName'=a.fc_function_name))
   and (p.guard_status<>'probe_passed' or (p.state='ready' and k.deployed_revision=k.revision
     and k.deployed_app_revision=a.deployed_revision))
   then p.guard_status end,
   jsonb_build_array(p.reservation_id,p.version,p.revision,p.state,p.guard_status,p.attempt_id,p.thumbprint,p.app_environment_id,
     k.key_id,k.revision,k.deployed_revision,k.deployed_app_revision,k.deployed_attempt_id,k.app_environment_id,k.xmin,
     d.operation_id,d.attempt_id,d.signing_key_id,d.signing_key_revision,d.public_key_thumbprint,d.app_environment_id,d.xmin,
     dep.id,dep.generation,dep.source_ref,dep.xmin,
     b.id,b.generation,b.external_id,b.xmin,addr.id,addr.generation,addr.external_id,addr.xmin)
 into strict guard,proof
 from (select 1) seed
 left join amux.app_api_enrollments p on p.environment_id=p_environment_id and p.team_id=a.team_id
   and p.app_id=a.id and p.role='provider'
 left join amux.app_api_signing_keys k on k.environment_id=p_environment_id and k.team_id=a.team_id and k.app_id=a.id
 left join amux.app_api_stage_one_deploy_receipts d on d.environment_id=p_environment_id and d.team_id=a.team_id
   and d.app_id=a.id and d.attempt_id=a.deploy_attempt_id
 left join amux.app_environment_deployments dep on dep.environment_id=e.id and dep.verified_id=e.current_deployment_id
 left join amux.app_environment_bindings b on b.environment_id=e.id and b.purpose='function'
 left join amux.app_environment_bindings addr on addr.environment_id=e.id and addr.purpose='function_address';

 return jsonb_build_object('teamId',a.team_id,'namespaceReserved',reserved,'guardStatus',guard,
   'appEnvironmentId',case when m.phase='active' then e.id end,
   'version',encode(sha256(convert_to(jsonb_build_array(
     a.id,a.team_id,a.created_by_user_id,p_environment_id,permissions,reserved,guard,proof,
     a.fc_status,a.fc_function_name,a.fc_region,a.fc_endpoint,a.infra_profile,a.function_naming_mode,
     a.deployed_revision,a.deploy_attempt_id,a.deploy_token is not null,a.undeploy_operation is not null,
     m.phase,m.cutover_generation,e.id,e.generation,e.binding_revision,e.current_deployment_id,e.latest_attempt_id
   )::text,'UTF8')),'hex'));
exception when no_data_found then
 raise exception using errcode='PT403',message='app_api_forbidden';
when too_many_rows then
 raise exception using errcode='PT409',message='app_api_ambiguous_environment';
end $$;
revoke all on function amux.app_api_entry_evidence(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function amux.app_api_entry_evidence(uuid,uuid,uuid) to service_role;
