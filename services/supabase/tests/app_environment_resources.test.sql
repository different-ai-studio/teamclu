-- a1_resources
begin;
select plan(8);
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
set local role authenticated;
select set_config('request.jwt.claims',json_build_object('sub',:'creator','role','authenticated')::text,true);
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,visibility,function_naming_mode)
values (:'a',:'team',:'actor','A','a1-a','static_web',:'org','personal','app_code');
reset role;
select ok(not has_function_privilege('authenticated','amux.read_app_environment_resources(uuid,uuid)','execute')
  and not has_function_privilege('anon','amux.read_app_environment_resources(uuid,uuid)','execute'),'service only');
update amux.app_environment_creation set enabled=true;
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,visibility)
values (:'b',:'team',:'actor','B','a1-b','static_web',:'org','personal');
select amux.initial_app_environment(:'b') env \gset
select amux.insert_app_environment(:'a','default',null) oldenv \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,source_revision,phase)
 values (:'a',:'oldenv','r','shadow');
update amux.apps set fc_function_name=app_code where id=:'a';
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,external_id,manager)
 values (:'oldenv','function','123','cn-hangzhou','function:original','original','legacy');
set local role service_role;
select is(amux.read_app_environment_resources(:'a',:'oldenv'),null::jsonb,'shadow not active');
select is(amux.read_app_environment_resources(:'b',:'oldenv'),null::jsonb,'cross app blocked');
select is(amux.read_app_environment_resources(:'b',:'env')->>'code',
 (select code from amux.app_environments where id=:'env'),'fixed code');
select is(amux.read_app_environment_resources(:'b',:'env')->'bindings','[]'::jsonb,'not provisioned');
reset role;
update amux.app_environment_migrations set phase='active' where app_id=:'a';
select is((select external_id from amux.app_environment_bindings where environment_id=:'oldenv' and purpose='function_address'),
 (select app_code from amux.apps where id=:'a'),'migration exclusively reserves original name');
select is((select b#>>'{evidence,functionName}' from jsonb_array_elements(amux.read_app_environment_resources(:'a',:'oldenv')->'bindings') b where b->>'purpose'='function'),
 (select app_code from amux.apps where id=:'a'),'FC name pinned alongside immutable id');
update amux.app_environments set lifecycle='archived' where id=:'oldenv';
select is(amux.read_app_environment_resources(:'a',:'oldenv'),null::jsonb,'inactive rejected');
select * from finish();
rollback;
