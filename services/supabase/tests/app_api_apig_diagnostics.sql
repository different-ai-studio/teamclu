begin;
select no_plan();
savepoint single_pair;
\i fixtures/app_api_catalog.sql
select pg_temp.catalog('draft',pg_temp.draft(0,'first')) d \gset
select pg_temp.catalog('publish',pg_temp.publish(:'d'));
select id op from amux.app_api_operations where app_id=:'b' and path='/internal/api/v1/items' \gset
select format('select amux.app_api_diagnose_single(%L,%L,%L,%L)',:'admin',:'a',:'op',:'env') legacy \gset
set local role service_role;
select is(amux.app_api_diagnose_single(:'admin',:'a',:'op',:'env')->>'desired','false','single pair remains readable');
reset role;
savepoint retiring;
update amux.app_api_operations set retiring_at=clock_timestamp() where id=:'op';
set local role service_role;
select lives_ok(:'legacy','single pair remains diagnosable during retirement');
rollback to retiring;
savepoint caller;
update amux.apps set multi_environment_enabled_at=now() where id=:'a';
set local role service_role;
select throws_ok(:'legacy','PT409',null,'legacy diagnosis cannot choose caller default');
rollback to caller;
update amux.apps set multi_environment_enabled_at=now() where id=:'b';
set local role service_role;
select throws_ok(:'legacy','PT409',null,'legacy diagnosis cannot choose target default');
rollback to single_pair;
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
insert into amux.app_api_apig_gateways values(:'env','gw-private','123','cn-hangzhou','env','api');
select gen_random_uuid() req,gen_random_uuid() sid,
 jsonb_build_object('callerAppId',:'a','callerAppEnvironmentId',:'ea','operationId',:'op','method','GET','path',:'path') input \gset
select format('select amux.app_api_apig_diagnose(%L,%L,%L,%L,%L,%L)',:'admin',:'b',:'eb',:'a',:'ea',:'op') lookup,
 format('select amux.app_api_apig_manage(''revoke'',%L,%L,%L,%L,null,null,null,null)',:'admin',:'b',:'eb',:'req') revoke_sql \gset
select ok(not has_function_privilege('authenticated','amux.app_api_apig_diagnose(uuid,uuid,uuid,uuid,uuid,uuid)','execute')
 and not has_function_privilege('anon','amux.app_api_apig_diagnose(uuid,uuid,uuid,uuid,uuid,uuid)','execute'),'no direct reads');
savepoint cross_team;
select gen_random_uuid() other_team,gen_random_uuid() foreign_app \gset
insert into amux.teams(id,slug,name,oid) values (:'other_team','remote-team','Remote team',:'team');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values
 ('00000000-0000-0010-0000-000000000404',:'other_team','member',:'admin','Other team');
insert into amux.members(id,status) values ('00000000-0000-0010-0000-000000000404','active');
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,app_code)
 values(:'foreign_app',:'other_team','00000000-0000-0010-0000-000000000404','Remote caller','remote-caller',
 'static_web',:'team','a-7m2q9vx4n8p5');
select amux.initial_app_environment(:'foreign_app') foreign_env \gset
select format('select amux.app_api_apig_diagnose(%L,%L,%L,%L,%L,%L)',:'writer',:'b',:'eb',:'foreign_app',:'foreign_env',:'op') remote_lookup \gset
set local role service_role;
select throws_ok(:'remote_lookup','PT403',null,'member denied for valid remote environment');
select throws_ok(replace(:'remote_lookup',:'foreign_env',gen_random_uuid()::text),'PT403',null,'member cannot distinguish missing remote environment');
rollback to cross_team;
set local role service_role;
select throws_ok(replace(:'lookup',:'admin',:'writer'),'PT403',null,'ordinary member cannot inspect empty grants');
select throws_ok(replace(:'lookup',:'ea',:'eb'),'PT404',null,'caller must own environment');
select throws_ok(replace(:'lookup',:'admin',gen_random_uuid()::text),'PT403',null,'outside team cannot inspect');
select is(amux.app_api_apig_diagnose(:'admin',:'b',:'eb',:'a',:'ea',:'op'),'{"grant":null}'::jsonb,'no default grants');
select amux.app_api_apig_manage('grant',:'admin',:'b',:'eb',:'req',:'env',:'input',:'sid',repeat('Q',95)||'=');
select is(amux.app_api_apig_diagnose(:'admin',:'b',:'eb',:'a',:'ea',:'op'),
 jsonb_build_object('grant',jsonb_build_object('edgeId',:'req','status','pending_deployment')),'only matching metadata');
select is(amux.app_api_apig_diagnose(:'admin',:'b',:'bt',:'a',:'ap',:'op'),'{"grant":null}'::jsonb,'no sibling inheritance');
reset role;
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'a',:'bob','admin');
set local role service_role;
select throws_ok(replace(:'lookup',:'admin',:'writer'),'PT403',null,'caller admin cannot inspect target grants');
select throws_ok(replace(:'revoke_sql',:'admin',:'writer'),'PT403',null,'caller admin cannot revoke target grants');
select amux.app_api_apig_key_status(:'writer',:'a',:'ea',:'env')->>'reservationId' rid \gset
select format('select amux.app_api_apig_rotate(%L,%L,%L,%L,%L,%L)',:'admin',:'a',:'ea',:'env',gen_random_uuid(),:'rid') rotate_sql \gset
reset role;
savepoint agent;
select gen_random_uuid() agent \gset
insert into auth.users(id,email,aud,role,instance_id) values(:'agent','delegated@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.actors(team_id,actor_type,user_id,display_name) values(:'team','agent',:'agent','Agent') returning id aid \gset
insert into amux.agents(id,owner_member_id,status) values(:'aid',:'actor','active');
insert into amux.app_delegations(delegate_user_id,principal_user_id) values(:'agent',:'admin');
set local role service_role;
select ok(jsonb_array_length(amux.app_api_catalog(:'agent','list',:'team',:'b',jsonb_build_object('gatewayEnvironmentId',:'env'))->'items')>0,'delegated agent discovers published team catalog');
select throws_ok(replace(:'lookup',:'admin',:'agent'),'PT403',null,'agent cannot inspect administrator projection');
select throws_ok(replace(:'revoke_sql',:'admin',:'agent'),'PT403',null,'agent cannot revoke');
select throws_ok(replace(:'rotate_sql',:'admin',:'agent'),'PT403',null,'agent cannot rotate');
rollback to agent;
savepoint dual;
insert into amux.teams(slug,name,oid) values('outside','Outside',:'team') returning id outside_team \gset
insert into amux.actors(team_id,actor_type,user_id,display_name) values(:'outside_team','agent',:'admin','Other Agent');
set local role service_role;
select throws_ok(:'lookup','PT403',null,'dual identity denied inspection');
select throws_ok(:'revoke_sql','PT403',null,'dual identity denied revocation');
select throws_ok(:'rotate_sql','PT403',null,'dual identity denied key rotation');
rollback to dual;
set local role service_role;
select amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',:'req',null,null,null,null);
select is(amux.app_api_apig_diagnose(:'admin',:'b',:'eb',:'a',:'ea',:'op')#>>'{grant,status}','revoking','recent withdrawal stays visible');
reset role;
select * from finish();
rollback;
