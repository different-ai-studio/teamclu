-- Direct desired-state authorizations; all public mutations are service-only.
-- Identity comes from the verified FC caller, never client-supplied identity.
create or replace function amux.app_access_for_user(p_app_id uuid,p_user_id uuid)
returns table (level text, delegated boolean, is_creator boolean)
language sql
stable
security definer
set search_path = pg_catalog, amux
as $$
  with app as (
    select a.id, a.org_id, a.created_by_user_id
      from amux.apps a
     where a.id = p_app_id
       and p_user_id is not null
       and exists (
         select 1
           from amux.actors x
           join amux.teams t on t.id = x.team_id
          where x.user_id = p_user_id
            and t.oid = a.org_id
       )
  ),
  direct as (
    select max(r) as r from (
      select 3 as r from app where app.created_by_user_id = p_user_id
      union all
      select case g.level when 'admin' then 3 when 'write' then 2 when 'read' then 1 end
        from amux.app_grants g
       where g.app_id = p_app_id
         and g.principal_user_id = p_user_id
    ) s
  ),
  via as (
    select max(r) as r from (
      select 3 as r
        from app
        join amux.app_delegations d on d.principal_user_id = app.created_by_user_id
       where d.delegate_user_id = p_user_id
      union all
      select case g.level when 'admin' then 3 when 'write' then 2 when 'read' then 1 end
        from amux.app_delegations d
        join amux.app_grants g on g.principal_user_id = d.principal_user_id
       where d.delegate_user_id = p_user_id
         and g.app_id = p_app_id
    ) s
  ),
  out as (
    select
      case greatest(coalesce(direct.r, 0), coalesce(via.r, 0))
        when 3 then 'admin' when 2 then 'write' when 1 then 'read'
      end as level,
      coalesce(via.r, 0) > coalesce(direct.r, 0) as delegated,
      coalesce(app.created_by_user_id = p_user_id, false) as is_creator
    from app, direct, via
  )
  select level, delegated, is_creator from out where level is not null
$$;


create or replace function amux.caller_app_access(p_app_id uuid)
returns table(level text,delegated boolean,is_creator boolean)
language sql stable security definer set search_path=pg_catalog,amux as $$
 select * from amux.app_access_for_user(p_app_id,auth.uid());
$$;
revoke all on function amux.app_access_for_user(uuid,uuid) from public,anon,authenticated;
grant execute on function amux.app_access_for_user(uuid,uuid) to service_role;

alter table amux.app_api_audit_events add column actor_user_id uuid,
 add column route_id uuid,add column route_version integer;

create table amux.app_api_stage_one_routes (
 id uuid primary key, environment_id uuid not null references amux.app_api_environments(id),
 team_id uuid not null,target_app_id uuid not null,
 method text not null check(method in ('GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS')),
 path text not null check(path ~ '^/internal/api/v1/[A-Za-z0-9_~-]+(/[A-Za-z0-9_~.-]+)*$' and path !~ '/\.{1,2}(/|$)'),
 enabled boolean not null,version integer not null check(version>0),desired_generation bigint not null check(desired_generation>0),
 created_by uuid not null,updated_by uuid not null,created_at timestamptz not null default now(),updated_at timestamptz not null default now(),
 unique(id,team_id),unique(environment_id,target_app_id,method,path),
 foreign key(target_app_id,team_id) references amux.apps(id,team_id) on delete cascade
);
create table amux.app_api_stage_one_route_callers (
 route_id uuid not null,team_id uuid not null,caller_app_id uuid not null,
 primary key(route_id,caller_app_id),
 foreign key(route_id,team_id) references amux.app_api_stage_one_routes(id,team_id) on delete cascade,
 foreign key(caller_app_id,team_id) references amux.apps(id,team_id) on delete cascade
);
create index app_api_stage_one_callers_app on amux.app_api_stage_one_route_callers(caller_app_id,route_id);
-- Response receipts have no live App FK: retries must not be reinterpreted after deletion.
create table amux.app_api_stage_one_idempotency (
 environment_id uuid not null references amux.app_api_environments(id),key text not null check(length(key) between 1 and 200),
 caller_user_id uuid not null,payload jsonb not null,result jsonb not null,created_at timestamptz not null default now(),
 primary key(environment_id,key)
);

create function amux.app_api_stage_one_view(p_route_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog,amux as $$
 select jsonb_build_object('id',r.id,'targetAppId',r.target_app_id,'method',r.method,'path',r.path,'enabled',r.enabled,
 'version',r.version,'desiredGeneration',r.desired_generation,'appliedGeneration',null,'state','pending',
 'riskCodes',jsonb_build_array('publication_pending'),'errorCode',null,
 'callerAppIds',coalesce((select jsonb_agg(c.caller_app_id order by c.caller_app_id) from amux.app_api_stage_one_route_callers c where c.route_id=r.id),'[]'::jsonb))
 from amux.app_api_stage_one_routes r where r.id=p_route_id;
$$;

-- Lock every existing witness used by the canonical one-hop rule. FOR SHARE
-- conflicts with downgrades and deletes; a fresh command then rechecks access.
-- All App rows are locked by the mutation before this helper and environments.
create function amux.app_api_stage_one_lock_admin(p_app_id uuid,p_user_id uuid) returns void
language plpgsql security definer set search_path=pg_catalog,amux as $$
declare witness record; actors uuid[]:='{}';teams uuid[]:='{}';principals uuid[]:='{}';grants uuid[]:='{}';
begin
 -- Remember exactly the rows actually locked. A concurrent new grant/actor must
 -- never become the sole witness during the final check without its own lock.
 for witness in select x.id,x.team_id from amux.actors x where x.user_id=p_user_id order by x.id for share loop
 actors:=array_append(actors,witness.id); teams:=array_append(teams,witness.team_id);end loop;
 perform 1 from amux.teams t where t.id=any(teams) order by t.id for share;
 for witness in select d.principal_user_id from amux.app_delegations d where d.delegate_user_id=p_user_id order by d.principal_user_id for share loop
 principals:=array_append(principals,witness.principal_user_id);end loop;
 for witness in select g.id from amux.app_grants g where g.app_id=p_app_id and
 (g.principal_user_id=p_user_id or g.principal_user_id=any(principals)) order by g.id for share loop
 grants:=array_append(grants,witness.id);end loop;
 if (select level from amux.app_access_for_user(p_app_id,p_user_id)) is distinct from 'admin'
 or not exists(select 1 from amux.apps a join amux.teams t on t.oid=a.org_id
 join amux.actors x on x.team_id=t.id where a.id=p_app_id and x.id=any(actors) and x.user_id=p_user_id)
 or not (exists(select 1 from amux.apps a where a.id=p_app_id and (a.created_by_user_id=p_user_id or a.created_by_user_id=any(principals)))
 or exists(select 1 from amux.app_grants g where g.id=any(grants) and g.app_id=p_app_id and g.level='admin'
 and (g.principal_user_id=p_user_id or g.principal_user_id=any(principals)))) then
 raise exception using errcode='PT403',message='app_api_forbidden'; end if;
end $$;

create function amux.app_api_stage_one_put_route(p_caller_user_id uuid,p_environment_id uuid,p_target_app_id uuid,
 p_route_id uuid,p_expected_version integer,p_input jsonb,p_idempotency_key text,p_app_allowlist uuid[] default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog,amux as $$
declare a amux.apps;e amux.app_api_environments;r amux.app_api_stage_one_routes;i amux.app_api_stage_one_idempotency;
 callers uuid[];request jsonb;result jsonb;next_generation bigint;jid uuid;
begin
 if p_input is null or jsonb_typeof(p_input)<>'object' then raise exception using errcode='PT422',message='app_api_invalid_input';end if;
 if (select array_agg(k order by k) from jsonb_object_keys(p_input) k) is distinct from array['callerAppIds','enabled','method','path']::text[]
 or jsonb_typeof(p_input->'method')<>'string' or jsonb_typeof(p_input->'path')<>'string'
 or jsonb_typeof(p_input->'enabled')<>'boolean' or jsonb_typeof(p_input->'callerAppIds')<>'array'
 or p_route_id is null or p_expected_version is null or p_expected_version<0
 or p_idempotency_key is null or length(btrim(p_idempotency_key))=0 or length(p_idempotency_key)>200 then
 raise exception using errcode='PT422',message='app_api_invalid_input';end if;
 if (p_input->>'method') not in ('GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS')
 or (p_input->>'path') !~ '^/internal/api/v1/[A-Za-z0-9_~-]+(/[A-Za-z0-9_~.-]+)*$'
 or (p_input->>'path') ~ '/\.{1,2}(/|$)'
 or jsonb_array_length(p_input->'callerAppIds')>100 then raise exception using errcode='PT422',message='app_api_invalid_input';end if;
 if exists(select 1 from jsonb_array_elements(p_input->'callerAppIds') v where jsonb_typeof(v)<>'string'
 or (v#>>'{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then
 raise exception using errcode='PT422',message='app_api_invalid_callers';end if;
 select coalesce(array_agg((v#>>'{}')::uuid order by (v#>>'{}')::uuid),'{}'::uuid[]) into callers from jsonb_array_elements(p_input->'callerAppIds') v;
 if cardinality(callers)<>(select count(distinct c) from unnest(callers) c)
 or ((p_input->>'enabled')::boolean and cardinality(callers)=0) then raise exception using errcode='PT422',message='app_api_invalid_callers';end if;
 -- App locks precede environment, same as the existing lifecycle/foundation.
 perform 1 from amux.apps where id=any(array_append(callers,p_target_app_id)) order by id for update;
 select * into a from amux.apps where id=p_target_app_id;
 if a.id is null or p_caller_user_id is null then raise exception using errcode='PT403',message='app_api_forbidden';end if;
 perform amux.app_api_stage_one_lock_admin(a.id,p_caller_user_id);
 -- Serialize UUID identity even across different environments/targets.
 perform pg_advisory_xact_lock(hashtextextended(p_route_id::text,0));
 select * into e from amux.app_api_environments where id=p_environment_id for update;
 if e.id is null then raise exception using errcode='PT403',message='app_api_forbidden';end if;
 -- The service passes the trusted deployment scope. Check current grants under
 -- the same environment lock used for writes, before any replay or replacement.
 if p_app_allowlist is not null and (
  not (array_append(callers,a.id) <@ p_app_allowlist)
  or exists(select 1 from amux.app_api_stage_one_routes current_route
   join amux.app_api_stage_one_route_callers current_grant on current_grant.route_id=current_route.id
   where current_route.id=p_route_id and current_route.environment_id=e.id and current_route.target_app_id=a.id
   and not (array[current_grant.caller_app_id] <@ p_app_allowlist))
 ) then raise exception using errcode='PT404',message='app_api_not_found';end if;
 request:=jsonb_build_object('targetAppId',a.id,'routeId',p_route_id,'expectedVersion',p_expected_version,
 'input',p_input||jsonb_build_object('callerAppIds',to_jsonb(callers)));
 select * into i from amux.app_api_stage_one_idempotency where environment_id=e.id and key=p_idempotency_key;
 if found then
 if i.caller_user_id<>p_caller_user_id or i.payload<>request then raise exception using errcode='PT409',message='app_api_idempotency_conflict';end if;
 return i.result;end if;
 if (select count(*) from amux.apps where id=any(callers) and team_id=a.team_id)<>cardinality(callers) then
 raise exception using errcode='PT403',message='app_api_forbidden';end if;
 select * into r from amux.app_api_stage_one_routes where id=p_route_id for update;
 if found then
 if row(r.environment_id,r.target_app_id,r.method,r.path) is distinct from row(e.id,a.id,p_input->>'method',p_input->>'path')
 or r.version<>p_expected_version then raise exception using errcode='PT409',message='app_api_version_conflict';end if;
 else
 if p_expected_version<>0 then raise exception using errcode='PT409',message='app_api_version_conflict';end if;
 if (select count(*) from amux.app_api_stage_one_routes where environment_id=e.id)>=1000 then
 raise exception using errcode='PT422',message='app_api_route_limit';end if;
 if exists(select 1 from amux.app_api_stage_one_routes where environment_id=e.id and target_app_id=a.id and method=p_input->>'method' and path=p_input->>'path') then
 raise exception using errcode='PT409',message='app_api_identity_conflict';end if;
 end if;
 update amux.app_api_environments set generation=generation+1 where id=e.id returning generation into next_generation;
 insert into amux.app_api_stage_one_routes(id,environment_id,team_id,target_app_id,method,path,enabled,version,desired_generation,created_by,updated_by)
 values(p_route_id,e.id,a.team_id,a.id,p_input->>'method',p_input->>'path',(p_input->>'enabled')::boolean,1,next_generation,p_caller_user_id,p_caller_user_id)
 on conflict(id) do update set enabled=excluded.enabled,version=app_api_stage_one_routes.version+1,desired_generation=excluded.desired_generation,updated_by=excluded.updated_by,updated_at=now();
 delete from amux.app_api_stage_one_route_callers where route_id=p_route_id;
 insert into amux.app_api_stage_one_route_callers select p_route_id,a.team_id,c from unnest(callers) c;
 update amux.app_api_jobs set state='superseded',lease_token=null,lease_owner=null,lease_until=null where environment_id=e.id and state in ('queued','running');
 insert into amux.app_api_jobs(environment_id,team_id,app_id,generation) values(e.id,a.team_id,a.id,next_generation) returning id into jid;
 insert into amux.app_api_audit_events(environment_id,app_id,team_id,event_code,generation,actor_user_id,route_id,route_version) values(e.id,a.id,a.team_id,'JOB_QUEUED',next_generation,p_caller_user_id,p_route_id,coalesce(r.version,0)+1);
 result:=amux.app_api_stage_one_view(p_route_id);
 insert into amux.app_api_stage_one_idempotency(environment_id,key,caller_user_id,payload,result) values(e.id,p_idempotency_key,p_caller_user_id,request,result);
 return result;
end $$;

create function amux.app_api_stage_one_list_routes(p_caller_user_id uuid,p_target_app_id uuid,p_environment_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
 if (select level from amux.app_access_for_user(p_target_app_id,p_caller_user_id)) is distinct from 'admin'
 or not exists(select 1 from amux.app_api_environments where id=p_environment_id) then
 raise exception using errcode='PT403',message='app_api_forbidden';end if;
 return coalesce((select jsonb_agg(amux.app_api_stage_one_view(id) order by method,path,id)
 from amux.app_api_stage_one_routes where target_app_id=p_target_app_id and environment_id=p_environment_id),'[]'::jsonb);
end $$;
create or replace function amux.app_api_invalidate_app() returns trigger language plpgsql security definer set search_path=pg_catalog,amux as $$
declare eid uuid; invalidated_generation bigint;
begin
 if TG_OP='UPDATE' then
  if new.fc_status is not distinct from old.fc_status and new.fc_endpoint is not distinct from old.fc_endpoint and new.deployed_revision is not distinct from old.deployed_revision then return new; end if;
 end if;
 -- Include jobs even if this app has no caller/key metadata. Lock environments in order.
 for eid in select e.id from amux.app_api_environments e where e.id in (
  select environment_id from amux.app_api_callers where app_id=old.id union
  select environment_id from amux.app_api_signing_keys where app_id=old.id union
  select environment_id from amux.app_api_jobs where app_id=old.id union
  select r.environment_id from amux.app_api_stage_one_routes r where
  (r.target_app_id=old.id or exists(select 1 from amux.app_api_stage_one_route_callers c where c.route_id=r.id and c.caller_app_id=old.id))
 ) order by e.id for update loop
  update amux.app_api_environments set generation=generation+1 where id=eid returning generation into invalidated_generation;
  update amux.app_api_jobs set state='superseded',lease_token=null,lease_owner=null,lease_until=null where environment_id=eid and state in ('queued','running');
   update amux.app_api_stage_one_routes r set enabled=false,version=version+1,desired_generation=invalidated_generation,updated_at=now()
   where r.environment_id=eid and r.enabled and (r.target_app_id=old.id or exists(select 1 from amux.app_api_stage_one_route_callers c where c.route_id=r.id and c.caller_app_id=old.id));
  -- Never supersede a pending removal without replacement, even when every
  -- route is already disabled (or a previous App delete removed the last row).
  insert into amux.app_api_jobs(environment_id,team_id,app_id,generation) values(eid,old.team_id,old.id,invalidated_generation);
  update amux.app_api_callers set deployed_revision=null,deployed_app_revision=null where environment_id=eid and app_id=old.id;
  update amux.app_api_signing_keys set deployed_revision=null,deployed_app_revision=null where environment_id=eid and app_id=old.id;
  insert into amux.app_api_audit_events(environment_id,app_id,team_id,event_code,generation) values(eid,old.id,old.team_id,case when TG_OP='DELETE' then 'APP_DELETED' else 'APP_INVALIDATED' end,invalidated_generation);
 end loop;
 if TG_OP='DELETE' then return old; end if; return new;
end $$;

-- No direct client writes and no explicit-user calls from unverified clients.
do $$ declare t text; f regprocedure;begin
 foreach t in array array['app_api_stage_one_routes','app_api_stage_one_route_callers','app_api_stage_one_idempotency'] loop
 execute format('alter table amux.%I enable row level security',t);
 execute format('revoke all on amux.%I from public,anon,authenticated,service_role',t);
 execute format('grant select on amux.%I to service_role',t);
 end loop;
 for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='amux' and p.proname like 'app_api_stage_one_%' loop
 execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
 end loop;
end $$;
grant execute on function amux.app_api_stage_one_put_route(uuid,uuid,uuid,uuid,integer,jsonb,text,uuid[]),
 amux.app_api_stage_one_list_routes(uuid,uuid,uuid) to service_role;
comment on table amux.app_api_stage_one_routes is 'ops-mcp-reader: business';
comment on table amux.app_api_stage_one_route_callers is 'ops-mcp-reader: business';
do $$ begin
 if to_regprocedure('ops_mcp_reader_admin.reconcile_business_reads()') is not null then perform ops_mcp_reader_admin.reconcile_business_reads();end if;
end $$;
