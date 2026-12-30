begin;
select no_plan();
\i fixtures/app_promotion.psql
select ok(not has_function_privilege('authenticated','amux.can_direct_deploy(uuid,uuid,uuid)','execute')
 and has_function_privilege('service_role','amux.can_direct_deploy(uuid,uuid,uuid)','execute'),'service capability only');
select ok(amux.can_direct_deploy(:'reader',:'a',:'ea'),'environment admin');
select ok(not amux.can_direct_deploy(:'reader',:'a',:'et'),'environment reader');
select ok(not amux.can_direct_deploy(:'admin',:'a',:'eb'),'different app');
select ok(amux.can_direct_deploy(:'admin',:'b',:'eb'),'A1 creator');
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'b',:'reviewer','read');
insert into amux.app_environment_permissions(app_id,app_environment_id,member_id,level)
 values(:'b',:'eb',:'reviewer','admin');
select ok(not amux.can_direct_deploy(:'reader',:'b',:'eb'),'A1 cannot elevate app reader');
update amux.app_member_access set permission_level='write' where app_id=:'b' and member_id=:'reviewer';
select ok(amux.can_direct_deploy(:'reader',:'b',:'eb'),'A1 app writer');
savepoint pilot;
select amux.reserve_environment_deploy(:'b',:'eb',null,'pilot',gen_random_uuid(),'live',:'reader');
select ok(amux.can_direct_deploy(:'reader',:'b',:'eb'),'pilot writer may continue own deploy');
rollback to pilot;
update amux.app_environment_permissions set level='none' where app_environment_id=:'eb' and member_id=:'reviewer';
select ok(not amux.can_direct_deploy(:'reader',:'b',:'eb'),'A1 explicit deny wins');
update amux.app_environment_permissions set level='write' where app_environment_id=:'ea' and member_id=:'reviewer';
select :'base'::jsonb||jsonb_build_object('userId',:'reader') viewer \gset
select is(amux.app_change_request('list',:'viewer')->>'canExecute','true','direct publisher');
select ok(amux.can_direct_deploy(:'reader',:'a',:'ea'),'environment writer');
insert into amux.app_forge_repos(app_id,remote_url) values(:'a','https://fixture.invalid/repo.git');
insert into amux.sessions(team_id,app_id,created_by_actor_id,mode,title) values(:'team',:'a',:'reviewer','collab','Work') returning id sid \gset
insert into amux.session_participants(session_id,actor_id) values(:'sid',:'reviewer');
select amux.read_app_environment_source(:'reader',:'a',:'ea')||'{"repositoryId":"gitea:fixture:12"}'::jsonb pin \gset
select is(amux.app_work_binding(:'reader',:'a',:'sid',:'ea',:'pin')->>'appEnvironmentId',:'ea','app reader with environment write can bind');
select gen_random_uuid() daemon,gen_random_uuid() bot \gset
insert into auth.users(id,email,aud,role,instance_id) values
 (:'daemon','writer@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values(:'bot',:'team','agent',:'daemon','Writer');
insert into amux.agents(id,owner_member_id,status) values(:'bot',:'reviewer','active');
select ok(amux.can_direct_deploy(:'daemon',:'a',:'ea'),'active agent inherits environment write');
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'a',:'bot','read');
insert into amux.app_environment_permissions values(:'a',:'ea',:'bot','none');
select ok(not amux.can_direct_deploy(:'daemon',:'a',:'ea'),'direct agent deny beats inherited write');
savepoint gateway;
insert into amux.app_environment_gateways values(:'a',:'ea',:'env');
select ok(amux.can_direct_deploy(:'admin',:'a',:'ea'),'gateway admin keeps B1 API access');
select ok(not amux.can_direct_deploy(:'reader',:'a',:'ea'),'no gateway writer expansion');
rollback to gateway;
select amux.environment_operation(:'reader',:'a',:'ea','deployRead','{}') snapshot \gset
select throws_ok(format('select amux.environment_operation(%L,%L,%L,''read'',''{}'')',:'reader',:'a',:'ea'),
 'PT403',null,'admin-only reads remain closed');
select jsonb_build_object('kind','deploy','token','write','revision','rev','attemptId',gen_random_uuid(),
 'idempotencyKey','write','expectedRevision',:'snapshot'::jsonb->>'revision') payload \gset
select throws_ok(format('select amux.environment_operation(%L,%L,%L,''begin'',%L)',:'reader',:'a',:'ea',
 :'payload'::jsonb||'{"kind":"undeploy"}'),'PT403',null,'no uninstall');
select amux.environment_operation(:'reader',:'a',:'ea','begin',:'payload') f \gset
select is(amux.environment_operation(:'reader',:'a',:'ea','assert',:'f'),'true'::jsonb,'own direct deploy');
select is(amux.environment_operation(:'reader',:'a',:'ea','cancel',:'f'),'true'::jsonb,'own cancellation');
select amux.app_change_request('policy',:'base'::jsonb||:'policy'::jsonb);
select ok(not amux.can_direct_deploy(:'reader',:'a',:'ea'),'protected writer');
select ok(not amux.can_direct_deploy(:'admin',:'a',:'ea'),'protected admin');
select throws_ok(format('select amux.environment_operation(%L,%L,%L,''deployRead'',''{}'')',:'reader',:'a',:'ea'),
 'PT403',null,'no protected write');
select * from finish();
rollback;
