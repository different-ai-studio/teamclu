begin;
select no_plan();
\i fixtures/app_api_b1_entrypoints.psql
\i fixtures/app_api_b1_joint.psql
\i fixtures/app_api_origin_deploy.psql
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
insert into amux.app_api_apig_gateways values(:'env','gw-private','123','cn-hangzhou','env','api');
select gen_random_uuid() req,gen_random_uuid() sid,
 jsonb_build_object('callerAppId',:'a','callerAppEnvironmentId',:'ea','operationId',:'op','method','GET','path',:'path') input \gset
select format('select amux.app_api_apig_manage(''grant'',%L,%L,%L,%L,%L,%L,%L,repeat(''Q'',95)||''='')',
 :'admin',:'b',:'eb',:'req',:'env',:'input',:'sid') grant_sql,
 format('select amux.app_api_resolve_environment_edge(%L,%L,%L,%L,%L,%L,''GET'',%L)',
 :'actor',:'a',:'ea',:'b',:'eb',:'op',:'path') resolve_sql \gset

-- This publication predates the probe reservation. Recreate the old
-- assignment, then exercise the lower-level service RPCs directly.
savepoint legacy_probe;
alter table amux.app_api_operations disable trigger reject_legacy_probe;
update amux.app_api_operations set path='/internal/api/v1/teamclu-readiness' where id=:'op';
alter table amux.app_api_operations enable trigger reject_legacy_probe;
set local role service_role;
select throws_ok(replace(:'resolve_sql',:'path','/internal/api/v1/teamclu-readiness'),
 'PT409','app_api_reserved_probe','old assignment cannot resolve the reserved probe');
select throws_ok(format('select amux.app_api_prepare_environment_edge(%L,%L,%L,%L,%L,%L,''GET'',%L,%L,%L)',
 :'actor',:'a',:'ea',:'b',:'eb',:'op','/internal/api/v1/teamclu-readiness',
 :'scope'::jsonb||'{"path":"/internal/api/v1/teamclu-readiness"}',:'req'),
 'PT409','app_api_reserved_probe','service cannot prepare a new edge from a legacy probe assignment');
reset role;
select is((select count(*) from amux.app_api_environment_edges),0::bigint,'no probe authorization persisted');
rollback to legacy_probe;

-- The inventory bootstraps both assignments against an unbound historical publication.
select is(:'scope'::jsonb->>'documentId',:'sibling'::jsonb->>'documentId','legacy publication remains shared');
insert into amux.app_api_origin_documents values((:'scope'::jsonb->>'documentId')::uuid,:'b',:'bt');
set local role service_role;
select throws_ok(:'lookup','PT409','app_api_operation_conflict','Test alone cannot place Prod');
select throws_ok(:'resolve_sql','PT409','app_api_operation_conflict','preexisting assignment cannot resolve a sibling publication');
select throws_ok(:'grant_sql','PT409',null,'Prod grant requires its own publication');
reset role;
select is((select count(*) from amux.app_api_environment_edges where id=:'req'),0::bigint,'denied grant creates no edge');

-- Publish the same operation for Prod, then update Test without changing Prod evidence.
set local role service_role;
select amux.app_api_origin_catalog(:'admin','draft',:'team',:'b',
 pg_temp.draft(1,'prod')||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'eb',
 jsonb_build_object('id',gen_random_uuid(),'ciphertext',repeat('P',95)||'=')) prod \gset
reset role;
select pg_temp.accept_origin(:'b',:'eb',:'env');
set local role service_role;
select amux.app_api_origin_catalog(:'admin','publish',:'team',:'b',
 pg_temp.publish(:'prod')||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'eb',null);
select lives_ok(:'grant_sql','Prod grant succeeds after its own publication');
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path') before_update \gset
select is(:'before_update'::jsonb->>'documentId',:'prod'::jsonb->>'documentId','Prod uses its own document');
select amux.app_api_origin_catalog(:'admin','draft',:'team',:'b',
 pg_temp.draft(2,'test')||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'bt',
 jsonb_build_object('id',gen_random_uuid(),'ciphertext',repeat('T',95)||'=')) test_doc \gset
reset role;
select pg_temp.accept_origin(:'b',:'bt',:'env');
set local role service_role;
select amux.app_api_origin_catalog(:'admin','publish',:'team',:'b',
 pg_temp.publish(:'test_doc')||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'bt',null);
select is(amux.app_api_resolve_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path'),
 :'before_update'::jsonb,'Test update preserves the full Prod recheck snapshot');
select is(amux.app_api_resolve_environment_edge(:'actor',:'a',:'ap',:'b',:'bt',:'op','GET',:'path')->>'documentId',
 :'test_doc'::jsonb->>'documentId','Test uses its latest document');
reset role;
select * from finish();
rollback;
