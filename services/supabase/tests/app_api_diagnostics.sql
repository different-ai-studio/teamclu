begin;
select no_plan();
\i fixtures/app_api_catalog.sql
\i fixtures/app_api_grant_route.sql
select pg_temp.catalog('draft',pg_temp.draft(0,'first')) d \gset
select pg_temp.catalog('publish',pg_temp.publish(:'d'));
select id op from amux.app_api_operations where app_id=:'b' and path='/internal/api/v1/items' \gset
select ok(not has_function_privilege('authenticated','amux.app_api_diagnose(uuid,uuid,uuid,uuid)','execute'),'no direct user RPC');
select throws_ok(format('select amux.app_api_diagnose(%L,%L,%L,%L)',:'writer',:'a',:'op',:'env'),'PT403',null,'caller administrator required');
select is(amux.app_api_diagnose(:'admin',:'a',:'op',:'env')->>'desired','false','no match');
select ok(amux.app_api_diagnose(:'admin',:'a',:'op',:'env') @>
 '{"publicationState":"unknown","observedAt":null,"guardStatus":null}','no route, no evidence');
select pg_temp.grant_route(0,'one',array[:'a'::uuid]);
select amux.app_api_diagnose(:'admin',:'a',:'op',:'env') diag \gset
select is(:'diag'::jsonb->>'preparationState','waiting_key','key pending');
select is(:'diag'::jsonb->'effective','null'::jsonb,'grant alone is not proof');
select ok(not (:'diag'::jsonb ?| array['callerAppIds','targetAppId','attemptId']),'no unrelated identifiers');
select ok(:'diag'::jsonb @> '{"publicationState":"pending","observedAt":null,"guardStatus":null}',
 'queued publication cannot prove deployment or ACK');
update amux.app_api_jobs set state='failed',stage_one_publisher_owned=true where state='queued';
select ok(amux.app_api_diagnose(:'admin',:'a',:'op',:'env') @>
 '{"publicationState":"failed","observedAt":null,"preparationState":"failed"}',
 'failure without scheduled retry remains failed');
select * from finish();
rollback;
