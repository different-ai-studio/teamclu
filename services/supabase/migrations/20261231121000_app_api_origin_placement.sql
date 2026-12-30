-- Match the public namespace reservation. Unbound historical publications
-- remain App-wide. Filter before selecting the latest version so another
-- environment's deployment cannot change a grant or its recheck evidence.
create or replace function amux.app_api_scoped_placement(
  p_actor uuid,p_caller uuid,p_ce uuid,p_target uuid,p_te uuid,p_op uuid,p_method text,p_path text
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare callers uuid[]; targets uuid[];
begin
  -- A filtered binding would be indistinguishable from a legacy publication.
  if row_security_active('amux.app_api_origin_documents'::regclass) then
    raise exception 'app_api_origin_scope_unavailable' using errcode='42501';
  end if;
  perform amux.app_api_lock_grant_pair(p_actor,p_caller,p_ce,p_target,p_te);
  if p_path='/internal/api/v1/teamclu-readiness' then
    raise exception 'app_api_reserved_probe' using errcode='PT409';
  end if;
  callers:=array(select gateway_environment_id from amux.app_api_scoped_placements
    where app_id=p_caller and app_environment_id=p_ce order by 1);
  targets:=array(select gateway_environment_id from amux.app_api_scoped_placements
    where app_id=p_target and app_environment_id=p_te order by 1);
  if cardinality(array(select unnest(callers) intersect select unnest(targets)))<>1 then
    raise exception 'app_api_ambiguous_environment' using errcode='PT409';
  end if;
  perform from amux.app_api_operations o
    join amux.app_api_operation_versions v on v.app_id=o.app_id and v.operation_id=o.id
    join amux.app_api_document_publications d on d.app_id=v.app_id and d.document_id=v.document_id
    left join amux.app_api_origin_documents x on x.app_id=d.app_id and x.document_id=d.document_id
    where (x.document_id is null or x.app_environment_id=p_te)
      and o.app_id=p_target and o.id=p_op and o.method=p_method and o.path=p_path
      and o.retiring_at is null and o.retired_at is null for share of o;
  if not found then raise exception 'app_api_operation_conflict' using errcode='PT409'; end if;
  return jsonb_build_object(
    'caller',jsonb_build_object('appId',p_caller,'appEnvironmentId',p_ce,'gatewayEnvironmentIds',callers),
    'target',jsonb_build_object('appId',p_target,'appEnvironmentId',p_te,'gatewayEnvironmentIds',targets));
end $$;

create or replace function amux.app_api_resolve_environment_edge(
  p_actor uuid,p_caller uuid,p_ce uuid,p_target uuid,p_te uuid,p_op uuid,p_method text,p_path text
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  c jsonb; t jsonb; shared uuid[]; gateway uuid;
  assignment record;
begin
  -- A filtered binding would be indistinguishable from a legacy publication.
  if row_security_active('amux.app_api_origin_documents'::regclass) then
    raise exception 'app_api_origin_scope_unavailable' using errcode='42501';
  end if;
  select * into c,t from amux.app_api_lock_grant_pair(p_actor,p_caller,p_ce,p_target,p_te);
  -- Historical assignments can predate the reserved probe constraint.
  if p_path='/internal/api/v1/teamclu-readiness' then
    raise exception 'app_api_reserved_probe' using errcode='PT409';
  end if;
  select array_agg(a.gateway_environment_id) into shared
    from amux.app_api_gateway_candidates a join amux.app_api_gateway_candidates b using(gateway_environment_id)
    where a.app_id=p_caller and a.app_environment_id=p_ce and b.app_id=p_target and b.app_environment_id=p_te;
  if cardinality(shared) is distinct from 1 then
    raise exception 'app_api_ambiguous_environment' using errcode='PT409';
  end if;
  gateway:=shared[1];
  select r.*,d.document_id,d.version into assignment from amux.app_api_environment_operations r
    join amux.app_api_operations o on o.id=r.operation_id and o.app_id=r.app_id
    join lateral (
      select p.document_id,p.version from amux.app_api_operation_versions v
        join amux.app_api_document_publications p using(app_id,document_id)
        left join amux.app_api_origin_documents x on x.app_id=p.app_id and x.document_id=p.document_id
        where v.app_id=p_target and v.operation_id=o.id
          and (x.document_id is null or x.app_environment_id=p_te)
        order by p.version desc limit 1
    ) d on true
    where r.app_id=p_target and r.app_environment_id=p_te and r.gateway_environment_id=gateway
      and o.id=p_op and o.method=p_method and o.path=p_path and o.retiring_at is null and o.retired_at is null
    for share of o;
  if not found then raise exception 'app_api_operation_conflict' using errcode='PT409'; end if;
  return jsonb_build_object(
    'teamId',t->>'teamId','gatewayEnvironmentId',gateway,
    'callerAppId',p_caller,'callerAppEnvironmentId',p_ce,'targetAppId',p_target,'targetAppEnvironmentId',p_te,
    'operationId',p_op,'method',p_method,'path',p_path,
    'callerRevision',c->>'revision','targetRevision',t->>'revision',
    'callerBindingRevision',c->>'bindingRevision','targetBindingRevision',t->>'bindingRevision',
    'callerGeneration',c->>'generation','targetGeneration',t->>'generation',
    'callerDeploymentId',c->>'currentDeploymentId','targetDeploymentId',t->>'currentDeploymentId',
    'documentId',assignment.document_id,'documentVersion',assignment.version,
    'routeId',assignment.route_id,'bindingVersion',assignment.binding_version,
    'gatewaysReady',(c->'gatewayEnvironmentIds' ? gateway::text) and (t->'gatewayEnvironmentIds' ? gateway::text));
end $$;
