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
-- Exercise the public Stage 2B writer on an unambiguous gateway. A later
-- savepoint exercises the historical dual-gateway population separately.
savepoint active_api;
select pg_temp.catalog('draft',pg_temp.draft(0,'first')) draft \gset
select pg_temp.catalog('publish',pg_temp.publish(:'draft'));
select jsonb_build_object('gatewayEnvironmentId',:'env','operationId',id,'expectedBindingVersion',0,
 'expectedRouteVersion',0,'idempotencyKey','active-grant','callerAppId',:'a') grant_input,
 jsonb_build_object(:'a','synthetic ciphertext') candidate
 from amux.app_api_operations where app_id=:'b' and path='/internal/api/v1/items' \gset
select amux.insert_app_environment(:'b','initial',null) eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 values(:'b',:'eb','active','fixture');
select throws_ok(format('select amux.app_api_operation(%L,''grant'',%L,%L,%L)',:'admin',:'b',:'grant_input',:'candidate'),
 '23514','api_peer_missing','active grant requires a fixed caller');
select ok(not exists(select from amux.app_api_stage_one_routes) and not exists(select from amux.app_api_callers)
 and not exists(select from amux.app_api_jobs) and not exists(select from amux.app_api_operation_receipts)
 and (select generation=0 from amux.app_api_environments where id=:'env'),'missing peer rolls back all grant effects');
select amux.insert_app_environment(:'a','initial',null) ea \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 values(:'a',:'ea','active','fixture');
set local role service_role;
select is(amux.app_api_operation(:'admin','grant',:'b',:'grant_input',:'candidate')->>'routeVersion','1',
 'retry succeeds via Stage 2B operation core');
reset role;
select ok(exists(select from amux.app_api_stage_one_routes r join amux.app_api_stage_one_route_callers c
 on c.route_id=r.id join amux.app_api_operation_routes o on o.route_id=r.id
 where r.enabled and r.environment_id=:'env' and o.environment_id=:'env' and r.target_app_id=:'b'
 and c.caller_app_id=:'a' and r.target_app_environment_id=:'eb' and c.caller_app_environment_id=:'ea'
 and c.provider_app_environment_id=:'eb'),'active grant pins gateway, provider and caller independently');

-- Exercise the same generation-fenced RPC used by FC, including a real
-- stale reservation followed by takeover and a successful deployment.
select gen_random_uuid() expired_attempt,gen_random_uuid() fresh_attempt \gset
select amux.reserve_environment_deploy(:'a',:'ea',null,'expired',:'expired_attempt','live',:'admin') expired_op \gset
update amux.app_lifecycle_operations set lease_until=now()-interval '1 minute' where id=:'expired_op';
select amux.reserve_environment_deploy(:'a',:'ea','expired','fresh',:'fresh_attempt','live',:'admin') fresh_op \gset
select amux.begin_app_lifecycle(:'a','deploy','fresh')->>'id' started \gset
update amux.app_lifecycle_operations set snapshot=snapshot||jsonb_build_object('archiveAttemptId',:'fresh_attempt') where id=:'fresh_op';
update amux.apps set fc_status='awaiting_build',fc_region='cn-hangzhou' where id=:'a';
select amux.reserve_environment_function(:'fresh_op',2,'123','cn-hangzhou','receipt-a',null);
update amux.apps set fc_status='deploying' where id=:'a';
select jsonb_build_object('token','fresh','attempt',:'fresh_attempt','status','succeeded',
 'requestHash',repeat('c',64),'revision',repeat('a',40),
 'functionBinding',jsonb_build_object('name','receipt-a','id','provider-a','account','123','region','cn-hangzhou'),
 'deployment',jsonb_build_object('fc_status','live','fc_endpoint','https://fixture.invalid','runtime','node',
 'deployed_auth_mode','none','deployed_type','static_web','uses_app_code_domain',false,'start_spec','{}'::jsonb,
 'git_commit_sha',repeat('a',40),'deployed_revision',repeat('a',40),'env_deployed_at',now()),
 'gateway',jsonb_build_object('p_environment_id',:'env','p_user_id',:'admin','p_function_name','receipt-a',
 'p_build_revision',repeat('a',40),'p_caller',jsonb_build_object('id',id,'revision',credential_revision,
 'ciphertextHash',encode(sha256(convert_to('synthetic ciphertext','UTF8')),'hex')),
 'p_evidence',jsonb_build_object('functionId','provider-a','deployMarker',md5('active'),
 'artifactKind','fc-zip-checksum','artifactIdentity','1234567890'))) receipt
 from amux.app_api_callers where app_id=:'a' and environment_id=:'env' \gset
set local role service_role;
select is(amux.finalize_environment_deploy(:'fresh_op',2,:'receipt')->>'fc_status','live','fenced deployment succeeds');
reset role;
select ok(exists(select from amux.app_api_stage_one_deploy_receipts r join amux.app_environments e
 on e.current_deployment_id=r.attempt_id and e.id=r.app_environment_id
 where r.environment_id=:'env' and e.id=:'ea' and r.attempt_id=:'fresh_attempt' and r.operation_id=:'fresh_op'),
 'receipt links the gateway and the deployed initial environment');
select amux.app_environment_api_evidence(:'a')->>'revision' before_late \gset
select throws_ok(format('select amux.finalize_environment_deploy(%L,1,%L)',:'expired_op',
 :'receipt'::jsonb||jsonb_build_object('attempt',:'expired_attempt','token','expired')),
 '55000','stale_environment_operation','expired receipt rejected after takeover');
select ok(amux.app_environment_api_evidence(:'a')->>'revision'=:'before_late'
 and (select current_deployment_id=:'fresh_attempt' and generation=2 from amux.app_environments where id=:'ea')
 and not exists(select from amux.app_api_stage_one_deploy_receipts where operation_id=:'expired_op'),
 'late receipt cannot change grant, gateway or deployment');
rollback to active_api;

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
