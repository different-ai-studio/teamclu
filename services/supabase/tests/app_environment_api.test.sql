begin;
select no_plan();
\i fixtures/app_api_catalog.sql
savepoint no_gateway;
insert into amux.app_environments(app_id,name) values(:'a','initial') returning id empty_id \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 values(:'a',:'empty_id','shadow',amux.app_environment_source_revision(:'a'));
set local role service_role;
select ok(amux.app_environment_api_evidence(:'a') @> '{"state":"ready","gateways":[],"edges":[],"staged":true}',
 'installed with no gateway is ready, not absent');
select amux.stage_api_environment_edges(array[:'a'::uuid]);
select amux.assert_api_environment_edges(:'a',amux.app_environment_api_evidence(:'a')->>'revision');
reset role;
select is((select count(*) from amux.app_api_callers),0::bigint,'empty stage never issues a key');
rollback to no_gateway;
insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem) values
 (:'env',:'team',:'b',:'b'||'-v1',E'-----BEGIN PUBLIC KEY-----\nU1BLSQ==\n-----END PUBLIC KEY-----');
\i fixtures/app_api_deploy.sql
select is(pg_temp.enroll('provider','import')#>>'{provider,attemptId}',:'attempt','import only the bound receipt');
\i fixtures/app_api_confirm.sql
select ok(pg_temp.confirm(:'attempt'),'verified imported provider is ready');
select amux.app_api_registry_put_route(:'admin',:'env',:'b',gen_random_uuid(),0,
 jsonb_build_object('method','GET','path','/internal/api/v1/items','callerAppIds',jsonb_build_array(:'a'),'enabled',true),
 'grant',null,:'teams')->>'state';
create temp table pub as select * from amux.app_api_stage_one_publisher_direct_claim(:'env',60);
select ok((select amux.app_api_stage_one_publisher_snapshot(environment_id,id,generation,lease_token) is not null from pub),'snapshot');
select ok((select amux.app_api_stage_one_publisher_prepare(environment_id,id,generation,lease_token,repeat('e',64)) from pub),'prepare');
select ok((select amux.app_api_stage_one_publisher_direct_finish(environment_id,id,generation,lease_token,true,repeat('e',64),null,
 jsonb_build_array(jsonb_build_object('method','GET','path','/internal/api/v1/items','targetAppId',:'b','callerAppIds',jsonb_build_array(:'a')))) from pub),'ACK');
select pg_temp.catalog('draft',pg_temp.draft(0,'first')) d \gset
select pg_temp.catalog('publish',pg_temp.publish(:'d'));
-- a1_api / API1. A second gateway has a suspended role and a disabled route.
select gen_random_uuid() g2,gen_random_uuid() r2 \gset
insert into amux.app_api_environments(id,name,generation,applied_generation,stage_one_publisher_managed)
 values(:'g2','second',1,1,true);
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state)
 values(:'g2',:'team',:'a','caller','suspended');
insert into amux.app_api_stage_one_routes(id,environment_id,team_id,target_app_id,method,path,enabled,version,desired_generation,created_by,updated_by)
 values(:'r2',:'g2',:'team',:'b','GET','/internal/api/v1/items',false,1,1,:'admin',:'admin');
insert into amux.app_api_stage_one_route_callers(route_id,team_id,caller_app_id) values(:'r2',:'team',:'a');
insert into amux.app_api_jobs(environment_id,team_id,app_id,generation,state,stage_one_publisher_owned,
 publisher_snapshot_hash,publisher_ack_lease_fingerprint)
 values(:'g2',:'team',:'b',1,'succeeded',true,repeat('e',64),sha256('lease')) returning id jid \gset
insert into amux.app_api_gateway_releases(environment_id,job_id,generation,snapshot_hash,publisher_instance,direct_routes_hash)
 values(:'g2',:'jid',1,repeat('e',64),'cloud-api-direct-v1',sha256('[]'));
insert into amux.app_environments(app_id,name) select id,'initial' from amux.apps;
create function pg_temp.map(id uuid) returns void language sql as $$
 insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,e.id,'shadow',amux.app_environment_source_revision(app_id) from amux.app_environments e where app_id=$1
$$;
select pg_temp.map(:'a');
select is(amux.app_environment_api_evidence(:'a')->>'state','wait','missing peer');
select pg_temp.map(:'b');
select ok(not has_function_privilege('authenticated','amux.stage_api_environment_edges(uuid[])','execute'),'service only');
select throws_ok(format('select amux.stage_api_environment_edges(array[%L::uuid])',:'a'),'P0001','api_component_incomplete','no partial stage');
select is(amux.app_environment_api_evidence(:'a')->>'state','ready','dual gateway');
select amux.app_environment_api_evidence(:'a')->>'revision' rev \gset
select throws_ok(format('select amux.assert_api_environment_edges(%L,%L)',:'a',:'rev'),'P0001','api_revision_changed','unstaged component');
savepoint stale;
update amux.app_environment_migrations set source_revision='changed' where app_id=:'b';
select throws_ok(format('select amux.stage_api_environment_edges(array[%L::uuid,%L::uuid])',:'a',:'b'),
 'P0001','api_revision_changed','stale shadow rejected');
rollback to stale;
set local role service_role;
select amux.stage_api_environment_edges(array[:'b'::uuid,:'a']);
select amux.stage_api_environment_edges(array[:'a'::uuid,:'b']);
select amux.assert_api_environment_edges(:'a',:'rev');
reset role;
select is(amux.app_environment_api_evidence(:'b')->>'revision',:'rev','shared stable revision');
select ok((select count(*)=2 and bool_and(c.caller_app_environment_id=amux.initial_app_environment(:'a')
 and c.provider_app_environment_id=amux.initial_app_environment(:'b')
 and r.target_app_environment_id=c.provider_app_environment_id and r.enabled=(r.environment_id=:'env'))
 from amux.app_api_stage_one_routes r join amux.app_api_stage_one_route_callers c on r.id=c.route_id),'both mappings preserve disable');
select is((select count(*) from amux.app_api_stage_one_deploy_receipts where app_environment_id=amux.initial_app_environment(app_id)),2::bigint,'receipts retained');
select is((select count(*) from amux.app_api_gateway_releases),2::bigint,'no publish');
select is((select count(*) from amux.app_api_callers),1::bigint,'no new caller');
savepoint partial;
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state)
 values(:'env',:'team',:'b','caller','suspended');
insert into amux.app_api_stage_one_route_callers(route_id,team_id,caller_app_id)
 select id,team_id,:'b' from amux.app_api_stage_one_routes where environment_id=:'env';
select ok((select x->'intended'=jsonb_build_array(:'a',:'b') and x->'actual'=jsonb_build_array(:'a')
 from jsonb_array_elements(amux.app_environment_api_evidence(:'a')->'edges') x where x->>'gatewayId'=:'env'),
 'partial ACK does not promote suspended caller');
select is(amux.app_environment_api_evidence(:'a')->>'state','ready','explained partial is preserved');
rollback to partial;
select throws_ok(format('update amux.app_api_stage_one_routes set environment_id=%L where id=%L',:'env',:'r2'),
 '23514','api_gateway_mismatch','cannot rebind a gateway');
savepoint cross_receipt;
update amux.app_api_enrollments set state='ready',attempt_id=:'attempt' where environment_id=:'g2';
select is(amux.app_environment_api_evidence(:'a')->>'state','block','wrong gateway receipt');
rollback to cross_receipt;
savepoint drift;
update amux.app_api_stage_one_deploy_receipts set verified_at=verified_at+interval '1 second';
select throws_ok(format('select amux.assert_api_environment_edges(%L,%L)',:'a',:'rev'),'P0001','api_revision_changed','late receipt');
rollback to drift;
savepoint pending;
update amux.app_api_enrollments set state='waiting_deploy' where environment_id=:'g2';
select is(amux.app_environment_api_evidence(:'a')->>'state','wait','pending grant');
rollback to pending;
savepoint missing;
delete from amux.app_api_direct_routes;
select is(amux.app_environment_api_evidence(:'a')->>'state','block','missing actual ACK route');
rollback to missing;
select throws_ok(format('update amux.app_api_stage_one_route_callers set caller_app_environment_id=amux.initial_app_environment(%L)',:'b'),'23514',null,'wrong endpoint');
update amux.app_environment_migrations set phase='active';
select amux.assert_api_environment_edges(:'b',:'rev');
insert into amux.app_api_requests(team_id,environment_id,caller_app_id,target_app_id,requester_user_id,purpose,document_id,document_version)
 select :'team',:'env',:'a',:'b',:'admin','fixture',id,version from amux.app_api_documents;
select is(amux.app_environment_api_evidence(:'a')->>'state','wait','Stage 2B request');
select ok((select caller_app_environment_id=amux.initial_app_environment(:'a') and provider_app_environment_id=amux.initial_app_environment(:'b')
 from amux.app_api_requests),'new legacy writes bind both');
select throws_ok('update amux.app_api_requests set team_id=gen_random_uuid()','23514',null,'cross-team');
select * from finish();
rollback;
