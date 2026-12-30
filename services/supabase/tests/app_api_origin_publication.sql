begin;
select no_plan();
\i fixtures/app_api_b1_entrypoints.psql
\i fixtures/app_api_b1_joint.psql
\i fixtures/app_api_origin_deploy.psql
\i fixtures/app_api_catalog.sql
\set name_a 'initial'
\set name_b 'Prod'
\i fixtures/app_api_scoped_initial.sql
insert into amux.app_environments(app_id,name,branch) values(:'b','Test','main') returning id bt \gset
insert into amux.app_api_apig_gateways values(:'env','gw-private','123','cn-hangzhou','env','api');
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 select :'env',app_id,id,'gateway.test' from amux.app_environments where id in (:'eb',:'bt');
create function pg_temp.scoped(action text,env uuid,input jsonb) returns jsonb language sql as $$
 select amux.app_api_origin_catalog('00000000-0000-0010-0000-000000000201',action,
  '00000000-0000-0010-0000-000000000001','00000000-0000-0010-0000-000000000012',
  input||'{"gatewayEnvironmentId":"00000000-0000-0010-0000-000000000101"}',env,
  case when action='draft' then jsonb_build_object('id',gen_random_uuid(),'ciphertext',repeat('A',95)||'=') end)
$$;
create function pg_temp.single(v integer,k text) returns jsonb language sql as $$
 select jsonb_set(d,'{operations}',jsonb_build_array(jsonb_set(d#>'{operations,0}','{path}',to_jsonb('/internal/api/v1/'||k))))
 from pg_temp.draft(v,k) d
$$;
set local role service_role;
select throws_ok(format('select pg_temp.scoped(''draft'',%L,%L)',:'bt',
 pg_temp.single(0,'wrong-target')||jsonb_build_object('deploymentId',gen_random_uuid())),
 'PT409','app_api_deployment_stale','draft cannot pin an unverified deployment');
select is(pg_temp.scoped('validate',:'bt','{}')->>'version','0','environment validation before registration');
select throws_ok(format('select pg_temp.scoped(''validate'',%L,''{}'')',:'ea'),
 'PT404',null,'validate rejects another application environment');
select pg_temp.scoped('draft',:'bt',pg_temp.single(0,'a')) a_doc \gset
reset role;
select pg_temp.accept_origin(:'b',:'bt',:'env');
set local role service_role;
select pg_temp.scoped('publish',:'bt',pg_temp.publish(:'a_doc')) first_pub \gset
select pg_temp.scoped('draft',:'eb',pg_temp.single(1,'b')) b_doc \gset
select ok(pg_temp.scoped('diff',:'eb',:'b_doc')#>'{changes,0}' ? 'callerAppIds','target admin sees impact');
select ok(not (amux.app_api_origin_catalog(:'writer','diff',:'team',:'b',
 :'b_doc'::jsonb||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'eb',null)#>'{changes,0}' ? 'callerAppIds'),
 'writer sees no caller identities');
select is(jsonb_array_length(pg_temp.scoped('diff',:'eb',:'b_doc')->'changes'),1,
 'Prod diff excludes Test operations');
select throws_ok(format('select pg_temp.scoped(''diff'',%L,%L)',:'bt',:'b_doc'),
 'PT409','app_api_context_conflict','sibling diff blocked');
select throws_ok(format('select pg_temp.scoped(''diff'',null,%L)',:'b_doc'),
 'PT409','app_api_context_conflict','legacy diff cannot omit environment');
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'bt',pg_temp.publish(:'b_doc')),
 'PT409',null,'document belongs to Prod only');
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'eb',
 pg_temp.publish(:'b_doc')||'{"expectedVersion":1}'),'PT409','app_api_version_conflict','stale version rejected');
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'eb',
 pg_temp.publish(:'b_doc')||'{"confirmTeamVisibility":false}'),'PT422',null,'visibility confirmation required');
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'eb',
 pg_temp.publish(:'b_doc')||'{"retirementPreviews":{"stale":{}}}'),'PT409','app_api_removal_blocked',
 'a global retirement preview cannot retire a sibling path');
reset role;
update amux.app_api_documents set deployment_id=gen_random_uuid() where id=(:'b_doc'::jsonb->>'documentId')::uuid;
set local role service_role;
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'eb',pg_temp.publish(:'b_doc')),
 'PT409','app_api_deployment_stale','deployment no longer matches the approved draft');
reset role;
update amux.app_api_documents set deployment_id=null where id=(:'b_doc'::jsonb->>'documentId')::uuid;
set local role service_role;
reset role;
select pg_temp.accept_origin(:'b',:'eb',:'env');
set local role service_role;
select lives_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'eb',pg_temp.publish(:'b_doc')),
 'Prod may publish a disjoint path without retiring Test');
select is(pg_temp.scoped('publish',:'bt',pg_temp.publish(:'a_doc')),:'first_pub'::jsonb,
 'Test publication replay survives newer Prod versions');
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'bt',
 pg_temp.publish(:'a_doc')||'{"migrationNotes":"changed"}'),'PT409','app_api_idempotency_conflict',
 'changed payload cannot replay a receipt');
select throws_ok(format('select amux.app_api_origin_catalog(%L,''publish'',%L,%L,%L,%L,null)',
 :'writer',:'team',:'b',pg_temp.publish(:'a_doc')||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'bt'),
 'PT403',null,'writer cannot replay an administrator receipt');
select pg_temp.scoped('draft',:'bt',pg_temp.single(2,'c')) removal \gset
select is(pg_temp.scoped('diff',:'bt',:'removal')#>>'{changes,0,path}','/internal/api/v1/a',
 'Test compares against its own last published version');
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'bt',pg_temp.publish(:'removal')),
 'PT409','app_api_removal_blocked','own path removal waits for environment-specific retirement');
reset role;
select is((select count(*) from amux.app_api_document_publications where app_id=:'b'),2::bigint,
 'one publication per accepted document');
select is((select count(*) from amux.app_api_operations where app_id=:'b' and retiring_at is null
 and retired_at is null and path in ('/internal/api/v1/a','/internal/api/v1/b')),2::bigint,'both operations stay active');
select * from finish();
rollback;
