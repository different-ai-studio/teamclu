-- a1_resources storage
begin; select no_plan();
\set org '00000000-0000-0000-00a1-000000000001'
\set team '00000000-0000-0000-00a1-000000000002'
\set creator '00000000-0000-0000-00a1-000000000003'
\set actor '00000000-0000-0000-00a1-000000000004'
\set a '00000000-0000-0000-00a1-000000000005'
\set b '00000000-0000-0000-00a1-000000000006'
insert into public.orgs(id,name) values (:'org','Identity');
insert into auth.users(id,email,aud,role,instance_id)
values (:'creator','a1@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.teams(id,slug,name,oid) values (:'team','a1-identity','A1',:'org');
insert into amux.actors(id,team_id,actor_type,user_id,display_name)
values (:'actor',:'team','member',:'creator','A1');
insert into amux.members(id,status) values (:'actor','active');
update amux.app_environment_creation set enabled=true;
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,visibility) values
(:'a',:'team',:'actor','A','a1-a','static_web',:'org','personal');
select amux.initial_app_environment(:'a') env \gset
select ok(not has_function_privilege('authenticated','amux.reserve_environment_storage(uuid,uuid,bigint,jsonb,uuid)','execute')
  and not has_function_privilege('anon','amux.reserve_environment_storage(uuid,uuid,bigint,jsonb,uuid)','execute'),'service only');
select jsonb_build_object('account','123','region','cn-hangzhou','profile',null,'bucket','files','purpose','storage',
  'prefix','env-files/'||:'env'||'/') pin \gset
set local role service_role;
select amux.reserve_environment_storage(:'a',:'env',0,:'pin',null);
select amux.reserve_environment_storage(:'a',:'env',0,:'pin',null);
select is((select count(*) from amux.app_environment_bindings where environment_id=:'env'),1::bigint,'idempotent');
select throws_ok(format('select amux.reserve_environment_storage(%L,%L,0,%L,null)',:'a',:'env',:'pin'::jsonb||change),
  '55000','storage_binding_conflict','reject drift '||change::text) from (values
 ('{"account":"456"}'::jsonb),('{"prefix":"env-files/"}'),('{"bucket":"other"}'),('{"profile":"other"}')) t(change);
select gen_random_uuid() attempt \gset
select amux.reserve_environment_deploy(:'a',:'env',null,'zip',:'attempt') op \gset
select amux.begin_app_lifecycle(:'a','deploy','zip');
select throws_ok(format('select amux.reserve_environment_storage(%L,%L,0,%L,null)',:'a',:'env',:'pin'),
 '55000','storage_binding_conflict','stale generation');
select (:'pin'::jsonb || jsonb_build_object('purpose','artifact','prefix','env-deployments/'||:'env'||'/','bucket','zip')) archive \gset
select throws_ok(format('select amux.reserve_environment_storage(%L,%L,1,%L,null)',:'a',:'env',:'archive'),
 '55000','storage_binding_conflict','no anonymous upload');
update amux.app_lifecycle_operations set snapshot=snapshot||jsonb_build_object('archiveAttemptId',:'attempt') where id=:'op';
select amux.reserve_environment_storage(:'a',:'env',1,:'archive',:'op');
select is((select external_id from amux.app_environment_bindings where environment_id=:'env' and purpose='artifact'),'zip','separate bucket');
reset role;
update amux.app_environment_creation set enabled=false;
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,visibility,oss_bucket) values
(:'b',:'team',:'actor','B','a1-b','static_web',:'org','personal','original');
select amux.insert_app_environment(:'b','initial',null) oldenv \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,source_revision,phase)
 values (:'b',:'oldenv','baseline','active');
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
  subpath,manager,external_id,evidence)
 values(:'oldenv','storage','123','cn-hangzhou','oss:original','app-files/'||:'b'||'/','legacy','original','{"version":"retained"}');
set local role service_role;
select amux.reserve_environment_storage(:'b',:'oldenv',0,:'pin'::jsonb||
  jsonb_build_object('bucket','original','prefix','app-files/'||:'b'||'/'),null);
select is((select evidence->>'version' from amux.app_environment_bindings where environment_id=:'oldenv'),
 'retained','legacy bucket and inventory preserved');
select throws_ok(format('select amux.reserve_environment_storage(%L,%L,0,%L,null)',:'a',:'oldenv',:'pin'),
 '55000','storage_binding_conflict','cross-app claim refused');
select * from finish();
rollback;
