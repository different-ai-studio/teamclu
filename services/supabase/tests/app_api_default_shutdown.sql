begin;
select no_plan();
\i fixtures/app_api_1b.sql
select ok(not has_function_privilege('authenticated','amux.app_api_default_shutdown(uuid)','execute'),'only the controller may request global withdrawal');
select ok(has_function_privilege('service_role','amux.app_api_default_shutdown(uuid)','execute'),'controller can drain');
select amux.app_api_stage_one_put_route(:'admin',:'env',:'b',gen_random_uuid(),0,
 jsonb_build_object('method','GET','path','/internal/api/v1/items','enabled',true,'callerAppIds',jsonb_build_array(:'a')),'new');
select generation as gen from amux.app_api_environments where id=:'env' \gset
select ok(not amux.app_api_default_shutdown(gen_random_uuid()),'unknown environment rejected');
select ok(amux.app_api_default_shutdown(:'env'),'drain accepted');
select ok(amux.app_api_default_shutdown(:'env'),'repeated poll accepted');
select is((select generation from amux.app_api_environments where id=:'env'),:gen::bigint+1,'exactly one new generation');
select ok((select not enabled and version=2 and desired_generation=:gen+1 from amux.app_api_stage_one_routes where environment_id=:'env'),'intent disabled and stale version fenced');
select is((select count(*) from amux.app_api_stage_one_route_callers c join amux.app_api_stage_one_routes r on r.id=c.route_id where environment_id=:'env'),0::bigint,'callers removed');
select is((select count(*) from amux.app_api_jobs where environment_id=:'env' and state='queued' and generation=:gen+1),1::bigint,'empty snapshot queued');
select * from finish();
rollback;
