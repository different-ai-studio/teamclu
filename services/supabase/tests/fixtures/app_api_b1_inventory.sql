-- Include inside a pgTAP transaction. Set b1_unprovisioned=true before
-- inclusion for Task 3 (published operations and bootstrap, no credentials).
\i fixtures/app_api_catalog.sql
\set actor '00000000-0000-0010-0000-000000000401'
\set bob '00000000-0000-0010-0000-000000000402'
\set path '/internal/api/v1/items'
select pg_temp.catalog('draft',pg_temp.draft(0,'edge')) draft \gset
select pg_temp.catalog('publish',pg_temp.publish(:'draft'));
select id op from amux.app_api_operations where app_id=:'b' and path=:'path' \gset
\set name_a 'Test'
\set name_b 'Prod'
\i fixtures/app_api_scoped_initial.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','Prod','main') returning id ap \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','Test','main') returning id bt \gset
insert into amux.app_api_environments(name) values('second') returning id other \gset
select format('select amux.app_api_scoped_placement(%L,%L,%L,%L,%L,%L,''GET'',%L)',
 :'actor',:'a',:'ea',:'b',:'eb',:'op',:'path') lookup \gset

-- Only A.Test also has G2. Neither grant exists after bootstrap.
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 select :'env',app_id,id,'gateway.test' from amux.app_environments where id in (:'ea',:'ap',:'eb',:'bt');
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(:'other',:'a',:'ea','secondary.test');

-- Pass both full sets returned by the real placement resolver.
create function pg_temp.b1_bootstrap(actor uuid,a uuid,ce uuid,b uuid,te uuid,op uuid,path text)
returns jsonb language plpgsql as $$
declare placement jsonb;
begin
 placement:=amux.app_api_scoped_placement(actor,a,ce,b,te,op,'GET',path);
 return amux.app_api_bootstrap_environment_edge(actor,a,ce,b,te,op,'GET',path,
   array(select jsonb_array_elements_text(placement#>'{caller,gatewayEnvironmentIds}'))::uuid[],
   array(select jsonb_array_elements_text(placement#>'{target,gatewayEnvironmentIds}'))::uuid[]);
end $$;
set local role service_role;
select pg_temp.b1_bootstrap(:'actor',:'a',:'ea',:'b',:'eb',:'op',:'path') scope \gset
select pg_temp.b1_bootstrap(:'actor',:'a',:'ap',:'b',:'bt',:'op',:'path') sibling \gset
reset role;

\if :{?b1_unprovisioned}
\else
  \set b1_unprovisioned false
\endif
\if :b1_unprovisioned
-- Omit identities and deployments for the first-grant scenario.
\else
select format('app_api_caller:%s:%s:v1',:'env',:'a') kind \gset
insert into amux.app_secrets(app_id,app_environment_id,kind,ciphertext,encryption_version)
 values(:'a',:'ea',:'kind','test',2) returning id sid \gset
insert into amux.app_secrets(app_id,app_environment_id,kind,ciphertext,encryption_version)
 values(:'a',:'ap',:'kind','prod',2) returning id psid \gset
set local role service_role;
select amux.app_api_stage_environment_identity(:'env',:'a',:'ea','caller',:'sid',null,null) rid \gset
select amux.app_api_stage_environment_identity(:'env',:'a',:'ap','caller',:'psid',null,null);
select amux.app_api_stage_environment_identity(:'env',:'b',:'eb','provider',null,'prod',repeat('p',43));
select amux.app_api_stage_environment_identity(:'env',:'b',:'bt','provider',null,'test',repeat('t',43));
reset role;
-- Model two verified B1 deployments and the platform's independent private trigger mapping.
update amux.app_environments set generation=1 where app_id=:'b';
insert into amux.app_environment_deployments(environment_id,status,generation,source_ref,verified_at,finished_at)
 select id,'succeeded',generation,'revision',now(),now() from amux.app_environments where app_id=:'b';
update amux.app_environments e set current_deployment_id=d.id,latest_attempt_id=d.id
 from amux.app_environment_deployments d where d.environment_id=e.id and e.id in (:'eb',:'bt');
insert into amux.app_environment_operations(app_id,environment_id,generation,kind,actor_id,binding_revision,
 attempt_id,token,request_key,begin_hash,source_ref,state,finished_at)
 select app_id,id,generation,'deploy',:'actor',binding_revision,current_deployment_id,id::text,'key','digest',
 'revision','succeeded',now() from amux.app_environments where app_id=:'b';
-- Synthetic platform records pinned independently of runtime projection.
create temporary table b1_private(environment_id uuid primary key,
 function_id text, trigger_id text, origin text) on commit drop;
insert into b1_private values
 (:'eb','fc-710','http-901','https://b-prod.cn-hangzhou-vpc.fcapp.run'),
 (:'bt','fc-850','http-302','https://b-test.cn-hangzhou-vpc.fcapp.run');
update amux.app_environment_runtime r set projection=projection||jsonb_build_object('fc_status','live',
 'fc_region','cn-hangzhou','fc_function_name',e.code,'fc_endpoint',p.origin,
 'deployed_revision','revision') from b1_private p join amux.app_environments e on e.id=p.environment_id
 where p.environment_id=r.environment_id;
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
 infra_profile,manager,external_id,generation)
 select e.id,purpose,'123','cn-hangzhou',purpose||':'||ext,a.infra_profile,'platform',ext,e.generation
 from b1_private p join amux.app_environments e on e.id=p.environment_id join amux.apps a on a.id=e.app_id
 cross join lateral (values ('function_address',e.code),('function',p.function_id),
   ('trigger',p.trigger_id)) b(purpose,ext);
insert into amux.app_api_scoped_origins(app_environment_id,attempt_id,function_id,trigger_id,upstream_origin)
 select e.id,d.verified_id,p.function_id,p.trigger_id,p.origin
 from b1_private p join amux.app_environments e on e.id=p.environment_id
 join amux.app_environment_deployments d on d.environment_id=e.id and d.verified_id=e.current_deployment_id;
-- Refresh snapshots after staging and deployment have advanced revisions.
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path') scope \gset
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'ap',:'b',:'bt',:'op','GET',:'path') sibling \gset
\endif
