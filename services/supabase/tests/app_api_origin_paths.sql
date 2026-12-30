begin;
select no_plan();
\i fixtures/app_api_catalog.sql
select lives_ok(format('insert into amux.app_api_operations(app_id,method,path) values (%L,''GET'',%L)',:'b',p),p)
 from unnest(array['/internal/api/v2/orders','/internal/api/check','/internal/api/'||repeat('a',498)]) p;
select throws_ok(format('insert into amux.app_api_operations(app_id,method,path) values (%L,''GET'',%L)',:'b',p),
 '23514',null,'reject '||left(p,40))
 from unnest(array['/internal/api','/internal/api/','/internal/api/health','/internal/api/v1/teamclu-readiness','/internal/api//x','/internal/api/../x',
 '/internal/api/x/.','/internal/api/x*','/internal/api/x%2Fy','/internal/api/check?a','/internal/api/'||repeat('a',499)]) p;
select ok(not has_function_privilege('anon','amux.app_api_origin_namespace_reserved(uuid,uuid)','execute')
 and not has_function_privilege('authenticated','amux.app_api_origin_namespace_reserved(uuid,uuid)','execute'),'server only');
set local role service_role;
select is(amux.app_api_origin_namespace_reserved(:'b',null),false,'unregistered app stays public');
reset role;
select pg_temp.catalog('draft',pg_temp.draft(0,'namespace')) draft \gset
select pg_temp.catalog('publish',pg_temp.publish(:'draft'));
select ok(amux.app_api_origin_namespace_reserved(:'b',null),'existing published namespace stays reserved');
\set name_a 'initial'
\set name_b 'initial'
\i fixtures/app_api_scoped_initial.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset
select amux.app_api_origin_secret(:'a',:'ea',:'admin','ensure',
 jsonb_build_object('id',gen_random_uuid(),'ciphertext',repeat('A',95)||'='),null) new_key \gset
select ok(amux.app_api_origin_namespace_reserved(:'a',:'ea'),'provider reserved with zero grants');
select ok(amux.app_api_origin_namespace_reserved(:'a',null),'unknown target must stay closed');
select is(amux.app_api_origin_namespace_reserved(:'a',:'et'),false,'unregistered sibling still public');
insert into amux.app_environments(app_id,name,branch) values(:'b','test','main') returning id bt \gset
select ok(amux.app_api_origin_namespace_reserved(:'b',:'bt'),'legacy publication applies to all environments');
-- Simulate the metadata of an environment-bound publication.
insert into amux.app_api_origin_documents(document_id,app_id,app_environment_id)
 values ((:'draft'::jsonb->>'documentId')::uuid,:'b',:'eb');
select is(amux.app_api_origin_namespace_reserved(:'b',:'bt'),false,'new publication does not reserve a sibling');
select ok(amux.app_api_origin_namespace_reserved(:'b',:'eb'),'published environment remains reserved even without a key');
select * from finish();
rollback;
