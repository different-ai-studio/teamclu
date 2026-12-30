-- Acceptance owns the target-admin check, snapshot locks, recheck policy
-- and invalidation. Identify a deployment only when it pins this revision.
create function amux.app_api_origin_status(p_app uuid,p_environment uuid,p_user uuid,p_action text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare result jsonb; rev integer; deployment uuid;
begin
 result:=amux.app_api_origin_acceptance(p_app,p_environment,p_user,p_action);
 select s.credential_revision,r.attempt_id into rev,deployment
 from amux.app_secrets s
 join amux.app_environments e on e.id=s.app_environment_id and e.app_id=s.app_id
 left join (amux.app_api_origin_deployments pin join amux.app_api_b1_receipts r using(operation_id))
   on r.app_id=e.app_id and r.environment_id=e.id and r.attempt_id=e.current_deployment_id
   and pin.secret_id=s.id and pin.credential_revision=s.credential_revision
 where s.app_id=p_app and s.app_environment_id=p_environment and s.kind='app_api_origin_key' and s.revoked_at is null;
 if deployment is null or result is null then
   result:=jsonb_build_object('status',case when rev is null then 'unconfigured'
      when deployment is null then 'pending_deployment' else 'pending' end);
 end if;
 return jsonb_build_object('revision',rev,'deploymentId',deployment,'status',result->'status',
   'checkedAt',result->'checkedAt','failure',result->'failure');
end $$;
revoke all on function amux.app_api_origin_status(uuid,uuid,uuid,text) from public,anon,authenticated;
grant execute on function amux.app_api_origin_status(uuid,uuid,uuid,text) to service_role;

-- Versions and optimistic concurrency remain App-wide. The comparison base
-- is the last publication in this environment at the draft's base version.
-- Never synthesize App-wide retirement previews for scoped operations.
create function amux.app_api_origin_diff(d amux.app_api_documents,env uuid,is_admin boolean)
returns jsonb language sql stable set search_path=pg_catalog as $$
 with previous as (
   select * from amux.app_api_operation_versions where document_id=(
     select p.document_id from amux.app_api_document_publications p
       join amux.app_api_origin_documents x using(app_id,document_id)
       where p.app_id=d.app_id and x.app_environment_id=env and p.version<=d.base_version
       order by p.version desc limit 1)
 ), proposed as (
   select * from amux.app_api_operation_versions where document_id=d.id
 )
 select coalesce(jsonb_agg(jsonb_build_object(
   'id',o.id,'method',o.method,'path',o.path,'affectedCallerCount',cardinality(impact.ids),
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
   select array(select distinct caller_app_id from amux.app_api_environment_edges
     where target_app_id=d.app_id and target_app_environment_id=env and operation_id=o.id
       and revoked_at is null order by caller_app_id) ids
 ) impact
$$;
revoke all on function amux.app_api_origin_diff(amux.app_api_documents,uuid,boolean)
 from public,anon,authenticated,service_role;

create or replace function amux.app_api_origin_catalog(p_caller_user_id uuid,p_action text,p_team_id uuid,p_app_id uuid,
 p_input jsonb,p_app_environment_id uuid,p_candidate jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare result jsonb; d amux.app_api_documents; actor uuid; admin boolean:=false;
begin
 if p_action in ('validate','diff') then
   if p_candidate is not null then raise exception 'app_api_invalid_input' using errcode='PT422'; end if;
   -- Retain the existing provider ACL, registry locks and version counter.
   result:=amux.app_api_catalog(p_caller_user_id,'validate',p_team_id,p_app_id,p_input);
   if p_app_environment_id is not null then
     perform amux.lock_environment_snapshots(array[p_app_id],array[p_app_environment_id]);
   end if;
   if p_action='validate' then return result; end if;
   select * into d from amux.app_api_documents where app_id=p_app_id and id=(p_input->>'documentId')::uuid;
   if not found then raise exception 'app_api_not_found' using errcode='PT404'; end if;
   if (select app_environment_id from amux.app_api_origin_documents where app_id=p_app_id and document_id=d.id)
      is distinct from p_app_environment_id then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
   if p_app_environment_id is null then
     return amux.app_api_catalog(p_caller_user_id,'diff',p_team_id,p_app_id,p_input);
   end if;
   actor:=amux.app_api_actor(d.team_id,p_caller_user_id,'member');
   if actor is not null then
     admin:=amux.app_api_environment_admin(actor,amux.read_environment_snapshot(actor,p_app_id,p_app_environment_id));
   end if;
   return jsonb_build_object('documentId',d.id,'digest',d.digest,'version',d.version,'baseVersion',d.base_version,
     'changes',amux.app_api_origin_diff(d,p_app_environment_id,admin));
 end if;
 if p_action is null or p_action not in ('draft','publish') then
   raise exception 'app_api_invalid_input' using errcode='PT422';
 end if;
 perform from amux.apps where id=p_app_id for update;
 if p_app_environment_id is null then
   if p_candidate is not null or exists(select from amux.app_secrets where app_id=p_app_id and kind='app_api_origin_key')
   then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
   return amux.app_api_catalog(p_caller_user_id,p_action,p_team_id,p_app_id,p_input);
 end if;
 if p_action='publish' and not exists(select from amux.app_api_origin_documents where
   app_id=p_app_id and app_environment_id=p_app_environment_id and document_id::text=p_input->>'documentId')
 then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
 perform amux.app_api_origin_secret(p_app_id,p_app_environment_id,p_caller_user_id,'ensure',
   case when p_action='draft' then p_candidate end,null);
 -- Include the environment in the original receipt fingerprint. A replay
 -- must not turn a historical App-wide publication into a scoped one.
 p_input:=p_input||jsonb_build_object('originAppEnvironmentId',p_app_environment_id);
 if p_action='publish' then
   return amux.app_api_origin_publish(p_caller_user_id,p_team_id,p_app_id,p_app_environment_id,p_input);
 end if;
 -- Legacy draft accepts only the App projection's deployment. Require
 -- independent evidence for this specific environment before delegating.
 if p_input->>'deploymentId' is not null and not exists(select from amux.app_environments e
   join amux.app_environment_deployments dep on dep.environment_id=e.id and dep.id=e.current_deployment_id
     and dep.verified_id=dep.id and dep.status='succeeded' and dep.finished_at is not null
   where e.app_id=p_app_id and e.id=p_app_environment_id and e.current_deployment_id::text=p_input->>'deploymentId')
 then raise exception 'app_api_deployment_stale' using errcode='PT409'; end if;
 result:=amux.app_api_catalog(p_caller_user_id,p_action,p_team_id,p_app_id,p_input);
 insert into amux.app_api_origin_documents(document_id,app_id,app_environment_id)
   values((result->>'documentId')::uuid,p_app_id,p_app_environment_id) on conflict do nothing;
 if not exists(select from amux.app_api_origin_documents where document_id=(result->>'documentId')::uuid
   and app_id=p_app_id and app_environment_id=p_app_environment_id)
 then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
 return result;
end $$;
