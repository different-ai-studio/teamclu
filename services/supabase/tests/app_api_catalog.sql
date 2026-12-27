begin;
select no_plan();
\i fixtures/app_api_catalog.sql
select ok(not has_function_privilege('authenticated','amux.app_api_catalog(uuid,text,uuid,uuid,jsonb)','execute'),'no unverified actor');
select ok(has_function_privilege('service_role','amux.app_api_catalog(uuid,text,uuid,uuid,jsonb)','execute'),'FC may invoke');
select ok(not has_table_privilege('service_role','amux.app_api_documents','insert'),'no direct writes');
select ok(not exists(select from pg_proc p where p.pronamespace='amux'::regnamespace
 and p.proname in ('app_api_catalog_provider','app_api_catalog_discover','app_api_catalog_diff')
 and has_function_privilege('service_role',p.oid,'execute')),'service cannot invoke internal helpers');
set local role service_role;
select is(amux.app_api_catalog(:'admin','validate',null,:'b',jsonb_build_object('gatewayEnvironmentId',:'env'))->>'version',
 '0','FC can derive provider team when team input is null');
select is(amux.app_api_catalog(:'admin','list',:'team',null,'{}')->'items','[]'::jsonb,'list requires no provider');
select throws_ok(format('select amux.app_api_catalog(null,''list'',%L,null,''{}'')',:'team'),'PT403',null,'null caller');
select throws_ok(format('select amux.app_api_catalog(%L,''list'',null,null,''{}'')',:'admin'),'PT403',null,'null team');
select throws_ok(format('select amux.app_api_catalog(%L,''validate'',null,null,''{}'')',:'admin'),'PT404',null,'null provider');
select throws_ok(format('select amux.app_api_catalog(%L,null,null,null,''{}'')',:'admin'),'PT422',null,'null action');
select throws_ok(format('select amux.app_api_catalog(%L,''list'',%L,null,null)',:'admin',:'team'),'PT422',null,'null input');
reset role;
savepoint path_length;
select throws_ok($$select pg_temp.catalog('draft',jsonb_set(pg_temp.draft(0,'over'),'{operations,0,path}',
 to_jsonb(rpad('/internal/api/v1/',513,'x'))))$$,'PT422','app_api_invalid_input','513 byte path rejected');
select is(pg_temp.catalog('draft',jsonb_set(pg_temp.draft(0,'max'),'{operations,0,path}',
 to_jsonb(rpad('/internal/api/v1/',512,'x'))))->>'version','1','512 byte path allowed');
rollback to path_length;
savepoint caller_only;
insert into amux.app_api_environments(id,name) values ('00000000-0000-0010-0000-000000000102','other');
select amux.app_api_default_put_route(:'admin','00000000-0000-0010-0000-000000000102',:'a',gen_random_uuid(),0,
 jsonb_build_object('method','GET','path','/internal/api/v1/test','callerAppIds',jsonb_build_array(:'b'),'enabled',false),
 'disabled-other','{}');
select is((select count(*) from amux.app_api_enrollments where app_id=:'b'),0::bigint,'disabled caller has no enrollment');
select throws_ok($$select pg_temp.catalog('validate')$$,'PT409','app_api_ambiguous_environment','other gateway disabled caller route');
rollback to caller_only;
select throws_ok($$select pg_temp.catalog('draft',pg_temp.draft(0,'dup') ||
 jsonb_build_object('operations',(pg_temp.draft(0,'dup')->'operations')|| (pg_temp.draft(0,'dup')->'operations')))$$,
 'PT422',null,'duplicate operations rejected');
select pg_temp.catalog('draft',pg_temp.draft(0,'one'),true) d \gset
select is(pg_temp.catalog('draft',pg_temp.draft(0,'one'),true),:'d'::jsonb,'identical retry');
select throws_ok($$select pg_temp.catalog('draft',pg_temp.draft(1,'one'),true)$$,'PT409','app_api_idempotency_conflict','changed retry');
select throws_ok($$select pg_temp.catalog('draft',pg_temp.draft(0,'two'))$$,'PT409','app_api_version_conflict','concurrent stale save');
select is(pg_temp.catalog('diff',:'d',true)#>>'{changes,0,change}','added','private preview');
\i fixtures/app_api_grant_route.sql
select pg_temp.grant_route(0,'route',array[:'a'::uuid]);
select is(pg_temp.catalog('diff',:'d',true)#>>'{changes,0,affectedCallerCount}','1','writer sees count');
select is(pg_temp.catalog('diff',:'d',true)#>'{changes,0,callerAppIds}',null::jsonb,'writer cannot see caller IDs');
select is(pg_temp.catalog('diff',:'d')#>>'{changes,0,callerAppIds,0}',:'a','admin sees caller IDs');
delete from amux.app_grants where app_id=:'b' and principal_user_id=:'writer';
select throws_ok($$select pg_temp.catalog('draft',pg_temp.draft(0,'one'),true)$$,'PT403',null,'lost access before replay');
select throws_ok(format('select pg_temp.catalog(''diff'',%L,true)',:'d'),'PT403',null,'guessed private draft');
insert into amux.app_api_environments(id,name) values ('00000000-0000-0010-0000-000000000102','other');
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state)
 values('00000000-0000-0010-0000-000000000102',:'team',:'b','provider','waiting_deploy');
select throws_ok($$select pg_temp.catalog('validate')$$,'PT409','app_api_ambiguous_environment','multiple gateways fail closed');
select * from finish();
rollback;
