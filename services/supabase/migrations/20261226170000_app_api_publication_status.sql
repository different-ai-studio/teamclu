-- NULL distinguishes an old ACK from a verified empty publication. Retain
-- only a digest for replay and indexed caller-set digests for the latest GET.
alter table amux.app_api_gateway_releases add column direct_routes_hash bytea;
create table amux.app_api_direct_routes (
 environment_id uuid not null,
 generation bigint not null,
 target_app_id uuid not null,
 method text not null,
 path text not null,
 callers_hash bytea not null,
 primary key(environment_id,target_app_id,method,path),
 foreign key(environment_id,generation) references amux.app_api_gateway_releases(environment_id,generation) on delete cascade
);
alter table amux.app_api_direct_routes enable row level security;
revoke all on amux.app_api_direct_routes from public,anon,authenticated,service_role;
comment on table amux.app_api_direct_routes is 'ops-mcp-reader: business';

create function amux.app_api_stage_one_publisher_direct_finish(
 p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid,p_success boolean,
 p_snapshot_hash text,p_error_code text,p_routes jsonb)
returns boolean language plpgsql security definer set search_path=pg_catalog,amux as $$
declare
 j amux.app_api_jobs;
 routes_hash bytea;
begin
 if p_success is not true or jsonb_typeof(p_routes) is distinct from 'array' or jsonb_array_length(p_routes)>1000 then
   raise exception 'invalid direct publication';
 end if;
 perform 1 from amux.app_api_environments
   where id=p_environment_id and generation=p_generation and direct_write_hash is null for update;
 if not found then return false; end if;
 select * into j from amux.app_api_jobs
   where id=p_job_id and environment_id=p_environment_id and generation=p_generation;
 if not found or (j.state<>'succeeded' and j.lease_owner is distinct from 'cloud-api-direct-v1') then
   return false;
 end if;

 -- Reuse the lease, source, prepared hash and replay checks. Any rejected
 -- evidence below raises, rolling back the ACK and the audit row together.
 if not amux.app_api_stage_one_publisher_finish(p_environment_id,p_job_id,p_generation,p_lease_token,
   p_success,p_snapshot_hash,p_error_code) then return false; end if;
 routes_hash:=sha256(convert_to(p_routes::text,'UTF8'));
 if j.state='succeeded' then
   return exists(select from amux.app_api_gateway_releases
     where environment_id=p_environment_id and generation=p_generation and job_id=p_job_id
       and snapshot_hash=p_snapshot_hash and publisher_instance='cloud-api-direct-v1'
       and direct_routes_hash=routes_hash);
 end if;

 if exists(select from jsonb_array_elements(p_routes) t
   where (t - array['targetAppId','method','path','callerAppIds']) <> '{}'::jsonb
      or jsonb_typeof(t->'callerAppIds') is distinct from 'array'
      or jsonb_array_length(t->'callerAppIds') not between 1 and 100
      or (t->>'method') not in ('GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS')
      or (t->>'path') !~ '^/internal/api/v1/[A-Za-z0-9_~-]+(/[A-Za-z0-9_~.-]+)*$'
      or (t->>'path') ~ '/\.{1,2}(/|$)'
      or jsonb_array_length(t->'callerAppIds') <>
        (select count(distinct c::uuid) from jsonb_array_elements_text(t->'callerAppIds') c)) then
   raise exception 'invalid direct publication';
 end if;

 delete from amux.app_api_direct_routes where environment_id=p_environment_id;
 insert into amux.app_api_direct_routes(environment_id,generation,target_app_id,method,path,callers_hash)
 select p_environment_id,p_generation,(t->>'targetAppId')::uuid,t->>'method',t->>'path',
   sha256(convert_to((select jsonb_agg(c::uuid order by c::uuid) from jsonb_array_elements_text(t->'callerAppIds') c)::text,'UTF8'))
 from jsonb_array_elements(p_routes) t;
 update amux.app_api_gateway_releases set direct_routes_hash=routes_hash
   where environment_id=p_environment_id and generation=p_generation and job_id=p_job_id
     and snapshot_hash=p_snapshot_hash and publisher_instance='cloud-api-direct-v1';
 if not found then raise exception 'missing direct publication'; end if;
 return true;
end $$;
revoke all on function amux.app_api_stage_one_publisher_direct_finish(uuid,uuid,bigint,uuid,boolean,text,text,jsonb)
 from public,anon,authenticated;
grant execute on function amux.app_api_stage_one_publisher_direct_finish(uuid,uuid,bigint,uuid,boolean,text,text,jsonb)
 to service_role;

create or replace function amux.app_api_stage_one_view(p_route_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog,amux as $$
 with publication as (
   select r.*,c.callers,e.generation,
     case
       when j.state='failed' then 'PUBLISH_FAILED'
       when g.direct_routes_hash is null then 'pending'
       when not r.enabled and d.environment_id is null then 'disabled'
       when r.enabled and d.callers_hash=sha256(convert_to(c.callers::text,'UTF8')) then 'applied'
       else 'ROUTE_NOT_PUBLISHED'
     end as outcome
   from amux.app_api_stage_one_routes r
   join amux.app_api_environments e on e.id=r.environment_id
   cross join lateral (
     select coalesce(jsonb_agg(caller_app_id order by caller_app_id),'[]'::jsonb) callers
     from amux.app_api_stage_one_route_callers where route_id=r.id
   ) c
   left join amux.app_api_jobs j on j.environment_id=e.id and j.generation=e.generation
     and j.stage_one_publisher_owned and e.stage_one_publisher_managed and e.generation>=r.desired_generation
   left join amux.app_api_gateway_releases g on g.environment_id=e.id and g.generation=e.generation
     and g.job_id=j.id and g.snapshot_hash=j.publisher_snapshot_hash and g.publisher_instance='cloud-api-direct-v1'
     and j.state='succeeded' and j.publisher_ack_lease_fingerprint is not null
     and e.applied_generation=e.generation and e.direct_write_hash is null
   left join amux.app_api_direct_routes d on d.environment_id=g.environment_id and d.generation=g.generation
     and d.target_app_id=r.target_app_id and d.method=r.method and d.path=r.path
   where r.id=p_route_id
 )
 select jsonb_build_object('id',id,'targetAppId',target_app_id,'method',method,'path',path,'enabled',enabled,
   'version',version,'desiredGeneration',desired_generation,'callerAppIds',callers,
   'appliedGeneration',case when outcome in ('applied','disabled') then generation end,
   'state',case when outcome in ('PUBLISH_FAILED','ROUTE_NOT_PUBLISHED') then 'failed' else outcome end,
   'riskCodes',case when outcome='pending' then '["publication_pending"]'::jsonb
                    when outcome in ('applied','disabled') then '[]'::jsonb else '["publication_failed"]'::jsonb end,
   'errorCode',case when outcome in ('PUBLISH_FAILED','ROUTE_NOT_PUBLISHED') then outcome end)
 from publication;
$$;
