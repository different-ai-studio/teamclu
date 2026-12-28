-- Eligibility is platform policy, not proof of an enrollment or a route.
-- No client or legacy writer may populate these relations. An empty set denies.
create table amux.app_api_gateway_candidates (
  app_id uuid not null,
  app_environment_id uuid not null,
  gateway_environment_id uuid not null references amux.app_api_environments(id),
  primary key(app_id,app_environment_id,gateway_environment_id),
  foreign key(app_id,app_environment_id) references amux.app_environments(app_id,id) on delete cascade
);

-- An operation must be explicitly assigned to this target. The same operation
-- may have a different route in a sibling environment. No default inheritance.
create table amux.app_api_environment_operations (
  app_id uuid not null,
  app_environment_id uuid not null,
  gateway_environment_id uuid not null,
  operation_id uuid not null,
  route_id uuid not null unique default gen_random_uuid(),
  binding_version integer not null default 1 check(binding_version>0),
  primary key(app_id,app_environment_id,gateway_environment_id,operation_id),
  foreign key(app_id,app_environment_id,gateway_environment_id)
    references amux.app_api_gateway_candidates on delete cascade,
  foreign key(app_id,operation_id) references amux.app_api_operations(app_id,id) on delete cascade
);
alter table amux.app_api_gateway_candidates enable row level security;
alter table amux.app_api_environment_operations enable row level security;
revoke all on amux.app_api_gateway_candidates,amux.app_api_environment_operations
  from public,anon,authenticated,service_role;

create function amux.app_api_scope_revision() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='UPDATE' and (tg_table_name='app_api_gateway_candidates'
    or (old.app_id,old.app_environment_id,old.gateway_environment_id) is distinct from
       (new.app_id,new.app_environment_id,new.gateway_environment_id)) then
    raise exception 'immutable_scope' using errcode='23514';
  end if;
  perform amux.bump_environment_bindings(array[coalesce(new.app_id,old.app_id)],
                                        coalesce(new.app_environment_id,old.app_environment_id));
  return coalesce(new,old);
end $$;
revoke all on function amux.app_api_scope_revision() from public,anon,authenticated,service_role;
create trigger gateway_candidate_revision after insert or update or delete on amux.app_api_gateway_candidates
  for each row execute function amux.app_api_scope_revision();
create trigger environment_operation_revision after insert or update or delete on amux.app_api_environment_operations
  for each row execute function amux.app_api_scope_revision();

create function amux.app_api_environment_admin(actor uuid,target jsonb)
returns boolean language sql set search_path=pg_catalog as $$
  select (target->>'effectiveRole'='admin' and actor=amux.app_api_actor((target->>'teamId')::uuid,
    (select user_id from amux.actors where id=actor),'member')) is true
$$;
revoke all on function amux.app_api_environment_admin(uuid,jsonb) from public,anon,authenticated,service_role;

create function amux.app_api_lock_grant_pair(p_actor uuid,p_caller uuid,p_ce uuid,p_target uuid,p_te uuid,
  out c jsonb,out t jsonb) language plpgsql set search_path=pg_catalog as $$
begin
  perform amux.lock_environment_snapshots(array[p_caller,p_target],array[p_ce,p_te]);
  c:=amux.read_environment_snapshot(p_actor,p_caller,p_ce);
  t:=amux.read_environment_snapshot(p_actor,p_target,p_te);
  if c->>'teamId' is distinct from t->>'teamId' then
    raise exception 'invalid_environment_pair' using errcode='PT404';
  end if;
  if not amux.app_api_environment_admin(p_actor,t) then raise exception 'app_api_forbidden' using errcode='PT403'; end if;
  if exists(select from amux.app_lifecycle_operations where app_id in (p_caller,p_target)
       and kind in ('delete','undeploy') and status<>'succeeded')
     or exists(select from amux.app_environment_operations where environment_id in (p_ce,p_te)
       and kind='undeploy' and finished_at is null) or (c @> '{"lifecycle":"active","frozen":false}' and
      t @> '{"lifecycle":"active","frozen":false,"protected":false}') is not true then
    raise exception 'app_api_context_conflict' using errcode='PT409';
  end if;

end $$;
revoke all on function amux.app_api_lock_grant_pair(uuid,uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role;

create function amux.app_api_resolve_environment_edge(
  p_actor uuid,p_caller uuid,p_ce uuid,p_target uuid,p_te uuid,p_op uuid,p_method text,p_path text
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  c jsonb; t jsonb; shared uuid[]; gateway uuid;
  assignment record;
begin
  select * into c,t from amux.app_api_lock_grant_pair(p_actor,p_caller,p_ce,p_target,p_te);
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
        where v.app_id=p_target and v.operation_id=o.id order by p.version desc limit 1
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
revoke all on function amux.app_api_resolve_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text)
  from public,anon,authenticated,service_role;
grant execute on function amux.app_api_resolve_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text)
  to service_role;
