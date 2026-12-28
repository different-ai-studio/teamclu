begin;
select no_plan();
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
select has_table('amux','app_api_gateway_candidates','trusted eligibility exists before enrollment');
select format('select amux.app_api_resolve_environment_edge(%L,%L,%L,%L,%L,%L,''GET'',%L)',
 :'actor',:'a',:'ea',:'b',:'eb',:'op',:'path') resolve_sql \gset
select throws_ok(:'resolve_sql','PT409',null,'empty candidate intersection never means global access');
select format('select amux.app_api_bootstrap_environment_edge(%L,%L,%L,%L,%L,%L,''GET'',%L,%L,%L)',
 :'actor',:'a',:'ea',:'b',:'eb',:'op',:'path',array[:'env'::uuid],array[:'env'::uuid]) bootstrap_sql \gset
select throws_ok(replace(:'bootstrap_sql',:'actor',:'bob'),'PT403',null,'bootstrap verifies admin before reserving');
select throws_ok(replace(:'bootstrap_sql','GET','POST'),'PT409',null,'wrong method rolls back initialization');
select ok(not exists(select from amux.app_api_gateway_candidates),'failed bootstrap leaves no eligibility');
set local role service_role;
select lives_ok(:'bootstrap_sql','trusted platform selection bootstraps both sides without READY');
reset role;
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path') scope \gset
select is(amux.app_api_bootstrap_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',
 array[:'env'::uuid],array[:'env'::uuid]),:'scope'::jsonb,'retry retains route and revisions');
select ok(not has_function_privilege('authenticated',
 'amux.app_api_bootstrap_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid[],uuid[])','execute'),
 'user cannot supply gateway eligibility');
select ok(:'scope'::jsonb->>'gatewayEnvironmentId'=:'env' and :'scope'::jsonb->>'gatewaysReady'='false',
 'first grant resolves with neither side ready');
select ok(not exists(select from amux.app_environment_gateways) and not exists(select from amux.app_api_enrollments),
 'preparation never changes ready inputs');
select throws_ok(replace(:'resolve_sql',:'actor',:'bob'),'PT403',null,'needs provider admin');
select throws_ok(replace(:'resolve_sql','GET','POST'),'PT409',null,'wrong method');
select throws_ok(replace(:'resolve_sql',:'path',:'path'||'/extra'),'PT409',null,'exact path');
select ok(not has_table_privilege('service_role','amux.app_api_gateway_candidates','insert')
 and not has_table_privilege('authenticated','amux.app_api_environment_operations','insert'),'no client policy injection');
insert into amux.app_api_environments(name) values('second') returning id other_gateway \gset
insert into amux.app_api_gateway_candidates values(:'a',:'ea',:'other_gateway'),(:'b',:'eb',:'other_gateway');
select throws_ok(:'resolve_sql','PT409',null,'multiple shared candidates conflict even with only one bound operation');
delete from amux.app_api_gateway_candidates where gateway_environment_id=:'other_gateway';
select isnt(amux.app_api_resolve_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path')->>'targetRevision',
 :'scope'::jsonb->>'targetRevision','remove and re-add cannot replay a snapshot');
update amux.app_api_operations set retiring_at=now() where id=:'op';
select throws_ok(:'resolve_sql','PT409',null,'retiring operation rejected');
select * from finish();
rollback;
