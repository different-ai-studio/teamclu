begin;
select no_plan();
select has_function('amux','environment_operation',array['uuid','uuid','uuid','text','jsonb'],'environment operation RPC');
-- B1 race fixture
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_1b.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','initial','main') returning id ea \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','initial','main') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select pg_temp.cutover(true,pg_temp.secret_check_id());
insert into amux.app_env_vars(app_id,key,value) values(:'a','COLOR','blue');
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset
-- End B1 race fixture
select has_function('amux','environment_recycle',array['uuid','uuid','uuid','text','jsonb'],'private batch RPC');
select has_function('amux','environment_recycle_bin',array['uuid','uuid'],'private recycle list');
select ok(not has_function_privilege('authenticated','amux.environment_recycle_bin(uuid,uuid)','execute'),'service only');
select ok(has_function_privilege('service_role','amux.environment_recycle_bin(uuid,uuid)','execute'),'service callable');
select is(amux.environment_recycle_bin(:'admin',:'a'),'{"items":[],"atCapacity":false}'::jsonb,'empty bin');
select throws_ok(format('select amux.environment_recycle_bin(%L,%L)',gen_random_uuid(),:'a'),'PT404',null,'unrelated caller');
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'a','00000000-0000-0010-0000-000000000402','read');
select throws_ok(format('select amux.environment_recycle_bin(%L,%L)','00000000-0000-0010-0000-000000000202',:'a'),'PT403',null,'reader refused');
update amux.app_member_access set permission_level='admin' where app_id=:'a' and member_id='00000000-0000-0010-0000-000000000402';
select amux.set_app_environment_permission(:'admin',:'a',:'et','00000000-0000-0010-0000-000000000402','read',binding_revision)
 from amux.app_environments where id=:'et';
insert into amux.app_environments(app_id,name,branch) values(:'a','third','main');
select amux.environment_recycle(:'admin',:'a',:'et','delete','{}') receipt \gset
select is(amux.environment_recycle_bin(:'admin',:'a'),jsonb_build_object('items',jsonb_build_array(
 jsonb_build_object('appEnvironmentId',:'et'::text,'name','test','purgeAfter',:'receipt'::jsonb->>'purgeAfter','restorable',true)),
 'atCapacity',true),'only minimal metadata, original deadline and reserved slot');
select is(amux.environment_recycle_bin('00000000-0000-0010-0000-000000000202',:'a')->'items','[]'::jsonb,'target override respected');
select is(amux.environment_recycle_bin(:'admin',:'b')->'items','[]'::jsonb,'other app isolated');
select amux.environment_recycle(:'admin',:'a',:'et','restore','{}');
select is(amux.environment_recycle_bin(:'admin',:'a')->'items','[]'::jsonb,'restored batch no longer shown');
select * from finish();
rollback;
