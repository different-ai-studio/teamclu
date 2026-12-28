begin;
select no_plan();
select has_table('amux','app_api_scoped_placements','platform placement is independent of readiness');
\i fixtures/app_api_catalog.sql
\set actor '00000000-0000-0010-0000-000000000401'
\set bob '00000000-0000-0010-0000-000000000402'
\set path '/internal/api/v1/items'
select pg_temp.catalog('draft',pg_temp.draft(0,'edge')) draft \gset
select pg_temp.catalog('publish',pg_temp.publish(:'draft'));
select id op from amux.app_api_operations where app_id=:'b' and path=:'path' \gset
insert into amux.app_environments(app_id,name) values(:'a','Test') returning id ea \gset
insert into amux.app_environments(app_id,name) values(:'b','Prod') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 values(:'a',:'ea','active','fixture'),(:'b',:'eb','active','fixture');
\i ../manual/app-secret-cutover-functions.psql
update amux.apps set default_environment_id=amux.initial_app_environment(id),
 default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select is(pg_temp.cutover(true,pg_temp.secret_check_id()),'enabled','enable scoped secrets');
insert into amux.app_environments(app_id,name,branch) values(:'a','Prod','main') returning id ap \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','Test','main') returning id bt \gset
insert into amux.app_api_environments(name) values('second') returning id other \gset
select format('select amux.app_api_scoped_placement(%L,%L,%L,%L,%L,%L,''GET'',%L)',
 :'actor',:'a',:'ea',:'b',:'eb',:'op',:'path') lookup \gset
select throws_ok(:'lookup','PT409',null,'empty intersection denies access');
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 select :'env',app_id,id,'gateway.test' from amux.app_environments where app_id in (:'a',:'b');
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(:'other',:'a',:'ea','secondary.test');
savepoint ambiguous;
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(:'other',:'b',:'eb','secondary.test');
select throws_ok(:'lookup','PT409',null,'two shared gateways deny even when none are ready');
rollback to ambiguous;
insert into amux.teams(slug,name,oid) values('outside','Outside',:'team') returning id outside_team \gset
insert into amux.actors(team_id,actor_type,user_id,display_name) values(:'outside_team','member',:'admin','Other team')
 returning id outside_actor \gset
insert into amux.members(id,status) values(:'outside_actor','active');
select throws_ok(replace(:'lookup',:'actor',:'outside_actor'),'PT404',null,'same user in another team cannot resolve placement');
select throws_ok(replace(:'lookup',:'ea',:'eb'),'PT404',null,'environment must belong to caller');
select throws_ok(replace(:'lookup',:'actor',:'bob'),'PT403',null,'target admin required');
select throws_ok(replace(:'lookup',:'op',gen_random_uuid()::text),'PT409',null,'unpublished operation denied');
select throws_ok(replace(:'lookup',:'path',:'path'||'/extra'),'PT409',null,'exact path');
select throws_ok(replace(:'lookup',:'path','/internal/api/v1/teamclu-readiness'),'PT409','app_api_reserved_probe','probe cannot be granted');
select throws_ok(replace(:'lookup','GET','POST'),'PT409',null,'exact method');
select ok(not has_table_privilege('service_role','amux.app_api_scoped_placements','select,insert,update,delete')
 and not has_table_privilege('service_role','amux.app_api_scoped_origins','select,insert,update,delete')
 and not has_function_privilege('anon','amux.app_api_scoped_binding(uuid,uuid,uuid,text)','execute')
 and not has_function_privilege('authenticated','amux.app_api_scoped_origin(uuid,uuid,uuid)','execute')
 and not has_function_privilege('authenticated','amux.app_api_scoped_placement(uuid,uuid,uuid,uuid,uuid,uuid,text,text)','execute'),
 'service functions only');
-- Simulate a later migration owner with no inherited access to B1 helpers.
-- Test-only grants and owner changes are rolled back before the next case.
savepoint split_owner;
create role scoped_placement_fixture nologin noinherit bypassrls;
grant usage on schema amux to scoped_placement_fixture;
grant select on amux.app_api_scoped_placements, amux.app_api_operations,
 amux.app_api_operation_versions, amux.app_api_document_publications to scoped_placement_fixture;
grant update(id) on amux.app_api_operations to scoped_placement_fixture;
alter function amux.app_api_scoped_placement(uuid,uuid,uuid,uuid,uuid,uuid,text,text)
 owner to scoped_placement_fixture;
set local role service_role;
select throws_ok(:'lookup','42501',null,'missing cross-owner helper privilege denies placement');
reset role;
grant select on amux.app_lifecycle_operations,amux.app_environment_operations,
 amux.actors,amux.members to scoped_placement_fixture;
grant update(id) on amux.actors,amux.members to scoped_placement_fixture;
grant execute on function amux.lock_environment_snapshots(uuid[],uuid[]),
 amux.read_environment_snapshot(uuid,uuid,uuid),amux.app_api_environment_admin(uuid,jsonb),
 amux.app_api_actor(uuid,uuid,text) to scoped_placement_fixture;
grant execute on function amux.app_api_lock_grant_pair(uuid,uuid,uuid,uuid,uuid) to scoped_placement_fixture;
set local role service_role;
select lives_ok(:'lookup','separate owner can resolve through explicit helper grant');
reset role;
rollback to split_owner;
set local role service_role;
select amux.app_api_scoped_placement(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path') placement \gset
select is(jsonb_array_length(:'placement'::jsonb#>'{caller,gatewayEnvironmentIds}'),2,'full caller placement');
select amux.app_api_bootstrap_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',
 array[:'env',:'other']::uuid[],array[:'env']::uuid[]) scope \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'scope',gen_random_uuid());
select amux.app_api_bootstrap_environment_edge(:'actor',:'a',:'ap',:'b',:'bt',:'op','GET',:'path',
 array[:'env']::uuid[],array[:'env']::uuid[]);
select ok(amux.app_api_scoped_origin(:'env',:'b',:'eb') is null,'intent alone cannot route');
reset role;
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
select is(amux.app_api_scoped_binding(:'env',:'a',:'ea','caller')->>'reservationId',:'rid','stable reservation');
select isnt(amux.app_api_scoped_binding(:'env',:'a',:'ap','caller')->>'reservationId',:'rid','different username for Prod');
select is(amux.app_api_scoped_binding(:'env',:'a',:'ea','caller')->>'secretId',:'sid','scoped secret reference');
select is(amux.app_api_scoped_binding(:'env',:'b',:'eb','provider')->>'keyId','prod','provider metadata');
reset role;
-- Model two verified B1 deployments and the platform's independent private trigger mapping.
update amux.app_environments set generation=1 where app_id=:'b';
insert into amux.app_environment_deployments(environment_id,status,generation,source_ref,verified_at,finished_at)
 select id,'succeeded',generation,'revision',now(),now() from amux.app_environments where app_id=:'b';
update amux.app_environments e set current_deployment_id=d.id,latest_attempt_id=d.id
 from amux.app_environment_deployments d where d.environment_id=e.id;
insert into amux.app_environment_operations(app_id,environment_id,generation,kind,actor_id,binding_revision,
 attempt_id,token,request_key,begin_hash,source_ref,state,finished_at)
 select app_id,id,generation,'deploy',:'actor',binding_revision,current_deployment_id,id::text,'key','digest',
 'revision','succeeded',now() from amux.app_environments where app_id=:'b';
update amux.app_environment_runtime r set projection=projection||jsonb_build_object('fc_status','live',
 'fc_region','cn-hangzhou','fc_function_name',e.code,'fc_endpoint','https://'||e.code||'.cn-hangzhou-vpc.fcapp.run',
 'deployed_revision','revision') from amux.app_environments e where e.id=r.environment_id and e.app_id=:'b';
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
 infra_profile,manager,external_id,generation)
 select e.id,purpose,'123','cn-hangzhou',purpose||':'||ext,a.infra_profile,'platform',ext,e.generation
 from amux.app_environments e join amux.apps a on a.id=e.app_id cross join lateral
 (values ('function_address',e.code),('function','fc-'||e.code),('trigger','http-'||e.code)) b(purpose,ext)
 where e.app_id=:'b';
select ok(amux.app_api_scoped_origin(:'env',:'b',:'eb') is null,'missing private mapping');
insert into amux.app_api_scoped_origins(app_environment_id,attempt_id,function_id,trigger_id,upstream_origin)
 select id,current_deployment_id,'fc-'||code,'http-'||code,'https://'||code||'.cn-hangzhou-vpc.fcapp.run'
 from amux.app_environments where app_id=:'b';
set local role service_role;
select amux.app_api_scoped_origin(:'env',:'b',:'eb') prod,amux.app_api_scoped_origin(:'env',:'b',:'bt') test \gset
select matches(:'prod'::jsonb->>'gatewayHost','^e-[0-9a-f]{32}\.gateway\.test$','random private Host');
select isnt(:'prod'::jsonb->>'gatewayHost',:'test'::jsonb->>'gatewayHost','same GET path different Host');
select isnt(:'prod'::jsonb->>'upstreamOrigin',:'test'::jsonb->>'upstreamOrigin','different upstream');
reset role;
update amux.app_environments set name='Renamed' where id=:'eb';
update amux.apps set default_environment_id=:'bt' where id=:'b';
select is(amux.app_api_scoped_origin(:'env',:'b',:'eb'),:'prod'::jsonb,'rename and default switch retain binding');
select throws_ok(format('update amux.app_api_scoped_origins set upstream_origin=%L where app_environment_id=%L',
 'https://public.cn-hangzhou.fcapp.run',:'eb'),'23514',null,'public FC origin is never a private mapping');
savepoint drift;
select binding_revision old_revision from amux.app_environments where id=:'eb' \gset
update amux.app_api_scoped_origins set trigger_id='wrong' where app_environment_id=:'eb';
update amux.app_api_scoped_origins set trigger_id='http-'||(select code from amux.app_environments where id=:'eb')
 where app_environment_id=:'eb';
select ok((select binding_revision>:'old_revision' from amux.app_environments where id=:'eb'),
 'restoring an old private mapping cannot resurrect a prior revision');
rollback to drift;
update amux.app_api_scoped_origins set trigger_id='wrong' where app_environment_id=:'eb';
select ok(amux.app_api_scoped_origin(:'env',:'b',:'eb') is null,'wrong private trigger rejected');
rollback to drift;
update amux.app_environment_runtime set projection=projection||jsonb_build_object('fc_endpoint',:'test'::jsonb->>'upstreamOrigin')
 where environment_id=:'eb';
select ok(amux.app_api_scoped_origin(:'env',:'b',:'eb') is null,'sibling endpoint rejected');
rollback to drift;
delete from amux.app_environment_bindings where environment_id=:'eb' and purpose='trigger';
select ok(amux.app_api_scoped_origin(:'env',:'b',:'eb') is null,'no trigger');
rollback to drift;
update amux.app_environment_bindings set is_exclusive=false where environment_id=:'eb' and purpose='function';
select ok(amux.app_api_scoped_origin(:'env',:'b',:'eb') is null,'shared function denied');
rollback to drift;
update amux.app_environments set current_deployment_id=null where id=:'eb';
select ok(amux.app_api_scoped_origin(:'env',:'b',:'eb') is null,'stale attempt denied');
select * from finish();
rollback;
