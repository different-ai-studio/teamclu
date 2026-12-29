begin;
select no_plan();
select has_function('amux','manage_app_environment',array['uuid','uuid','text','jsonb'],'private management RPC');
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_1b.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','initial','main') returning id ea \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','initial','main') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
create function pg_temp.manage(op text,body jsonb) returns jsonb language sql as $$
 select amux.manage_app_environment('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',op,body)
$$;
\set req '{"name":"测试","branch":"main","idempotencyKey":"first"}'
select throws_ok(format('select pg_temp.manage(''reserve'',%L)',:'req'),'PT409',null,'requires A2');
update amux.app_environment_creation set enabled=true;
select pg_temp.cutover(true,pg_temp.secret_check_id());
select throws_ok(format('select pg_temp.manage(''reserve'',%L)',:'req'),'PT409',null,'requires remote');
insert into amux.app_forge_repos(app_id,remote_url) values(:'a','https://github.com/test/repo.git');
savepoint enrolled;
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state)
 values(:'env',:'team',:'a','caller','ready');
select throws_ok(format('select pg_temp.manage(''reserve'',%L)',:'req'),'PT409',null,'API participants excluded');
rollback to enrolled;
select pg_temp.manage('reserve',:'req') r \gset
select is(pg_temp.manage('reserve',:'req')->>'appEnvironmentId',:'r'::jsonb->>'appEnvironmentId','stable reservation');
select is((select multi_environment_enabled_at from amux.apps where id=:'a'),null,'reservation does not activate');
select throws_ok(format('select pg_temp.manage(''reserve'',%L)',:'req'::jsonb||'{"name":"other"}'),'PT409',null,'same key different input');
select throws_ok(format('insert into amux.app_lifecycle_operations(app_id,kind) values(%L,''delete'')',:'a'),
 '55000','lifecycle_conflict','app deletion blocked by pending registration');
select throws_ok(format('update amux.app_forge_repos set remote_url=''https://github.com/x/y'' where app_id=%L',:'a'),
 '55000','lifecycle_conflict','remote cannot change under reservation');
select pg_temp.manage('finish',:'r') result \gset
select (:'result'::jsonb->>'appEnvironmentId') id \gset
select is(pg_temp.manage('reserve',:'req'),:'result'::jsonb,'completed retry');
select ok((select multi_environment_enabled_at is not null from amux.apps where id=:'a'),'activated');
select ok((select current_deployment_id is null and latest_attempt_id is null and desired_config_ref is null from amux.app_environments where id=:'id')
 and not exists(select from amux.app_environment_bindings where environment_id=:'id')
 and not exists(select from amux.app_environment_permissions where app_environment_id=:'id')
 and not exists(select from amux.app_secrets where app_environment_id=:'id'),'no runtime, credentials, copies or overrides');
select is(pg_temp.manage('patch',jsonb_build_object('appEnvironmentId',:'id','name','共享')) ,
 :'result'::jsonb||'{"name":"共享"}','rename keeps shared branch, code and revision');
select throws_ok(format('select pg_temp.manage(''defaults'',%L)',jsonb_build_object('defaultEnvironmentId',:'eb')),'PT404',null,'foreign pointer');
select pg_temp.manage('defaults',jsonb_build_object('defaultWorkEnvironmentId',:'id'));
select ok((select default_environment_id=:'ea' and default_work_environment_id=:'id' from amux.apps where id=:'a'),'independent defaults');
insert into amux.app_member_access(app_id,member_id,permission_level)
 values(:'a','00000000-0000-0010-0000-000000000402','read');
insert into amux.app_environment_permissions values(:'a',:'id','00000000-0000-0010-0000-000000000402','none');
\set reader '00000000-0000-0010-0000-000000000202'
select is(amux.manage_app_environment(:'reader',:'a','list','{}')->>'defaultWorkEnvironmentId',null,'hidden default not substituted');
select throws_ok(format('select amux.manage_app_environment(%L,%L,''reserve'',%L)',:'reader',:'a',:'req'),'PT403',null,'admin required');
select pg_temp.manage('defaults',jsonb_build_object('defaultWorkEnvironmentId',:'ea'));
savepoint test_only;
delete from amux.app_environment_permissions where app_id=:'a' and app_environment_id=:'id';
insert into amux.app_environment_permissions values(:'a',:'ea','00000000-0000-0010-0000-000000000402','none');
select is(amux.manage_app_environment(:'reader',:'a','list','{}'),
 jsonb_build_object('items',jsonb_build_array((select amux.environment_record(e) from amux.app_environments e where e.id=:'id')),
 'defaultEnvironmentId',null,'defaultWorkEnvironmentId',null),'Test only reader sees neither hidden default nor initial entry');
rollback to test_only;
select jsonb_build_object('appEnvironmentId',:'id','branch','dev') patch \gset
select pg_temp.manage('inspect',:'patch') evidence \gset
select is(pg_temp.manage('patch',:'patch'::jsonb||:'evidence'::jsonb)->>'branch','dev','verified branch rebound');
select throws_ok(format('select pg_temp.manage(''patch'',%L)',:'patch'::jsonb||:'evidence'::jsonb),'PT409',null,'stale revision');
savepoint active_work;
insert into amux.app_lifecycle_operations(app_id,kind) values(:'a','undeploy');
select throws_ok(format('select pg_temp.manage(''inspect'',%L)',:'patch'::jsonb||jsonb_build_object('appEnvironmentId',:'ea')),
 'PT409',null,'in-flight undeploy blocks changing initial branch');
rollback to active_work;
savepoint limits;
select string_agg(chr(19968+i),'') big from generate_series(1,1200) i \gset
select throws_ok(format('select pg_temp.manage(''reserve'',%L)',jsonb_build_object('name',:'big','branch','dev','idempotencyKey','long','createFromSha',repeat('a',40))),
 'PT400',null,'oversize name rejected before Git');
select throws_ok(format('select pg_temp.manage(''reserve'',%L)',jsonb_build_object('name','key','branch','dev','idempotencyKey',left(:'big',86))),
 'PT400',null,'key length in bytes');
select throws_ok(format('select pg_temp.manage(''patch'',%L)',jsonb_build_object('name',left(:'big',86),'appEnvironmentId',:'id')),
 'PT400',null,'rename limit in bytes');
select is((select count(*) from amux.app_environment_registrations where state='pending'),0::bigint,'invalid input never reserved');
rollback to limits;
savepoint abandoned;
select jsonb_build_object('name','abandoned','branch','new','createFromSha',repeat('a',40),'idempotencyKey','abandoned') abandoned \gset
select pg_temp.manage('reserve',:'abandoned') stale \gset
update amux.app_environment_registrations set pending_until=clock_timestamp()-interval '1 second' where request_key='abandoned';
select throws_ok(format('select pg_temp.manage(''claim'',%L)',:'stale'),'PT409',null,'expired pre-read cannot create branch');
savepoint expired_guard;
select lives_ok(format('update amux.app_forge_repos set remote_url=''https://github.com/x/y'' where app_id=%L',:'a'),'expired read cannot block repo change');
select lives_ok(format('insert into amux.app_lifecycle_operations(app_id,kind) values(%L,''delete'')',:'a'),'expired read cannot block deletion');
rollback to expired_guard;
select pg_temp.manage('reserve',:'abandoned') fresh \gset
select isnt(:'fresh'::jsonb->>'appEnvironmentId',:'stale'::jsonb->>'appEnvironmentId','new lease fences prior worker');
select throws_ok(format('select pg_temp.manage(''cancel'',%L)',:'stale'),'PT409',null,'stale cancellation cannot affect fresh lease');
select pg_temp.manage('cancel',:'fresh'::jsonb||'{"retryable":true}');
select lives_ok(format('select pg_temp.manage(''reserve'',%L)',:'abandoned'),'transient read failure allows same-key retry');
rollback to abandoned;
savepoint create_branch;
select pg_temp.manage('reserve',jsonb_build_object('name','new','branch','new','createFromSha',repeat('a',40),'idempotencyKey','new')) ticket \gset
select pg_temp.manage('claim',:'ticket');
update amux.app_environment_registrations set pending_until=clock_timestamp()-interval '1 second' where request_key='new';
select throws_ok(format('select pg_temp.manage(''cancel'',%L)',:'ticket'),'PT409',null,'pending cancellation cannot release concurrent Git claim');
select throws_ok(format('insert into amux.app_lifecycle_operations(app_id,kind) values(%L,''delete'')',:'a'),
 '55000','lifecycle_conflict','expired read lease cannot release sending');
select throws_ok(format('select pg_temp.manage(''claim'',%L)',:'ticket'),'PT409',null,'only one Git writer');
select throws_ok(format('select pg_temp.manage(''reserve'',%L)',jsonb_build_object('name','new','branch','new','createFromSha',repeat('a',40),'idempotencyKey','new')),
 'PT409',null,'a concurrent retry must wait for the Git writer');
update amux.app_environment_registrations set claimed_at=now()-interval '31 seconds' where request_key='new';
select is(pg_temp.manage('reserve',jsonb_build_object('name','new','branch','new','createFromSha',repeat('a',40),'idempotencyKey','new'))->>'state',
 'sending','retry reconciles only after bounded Git calls');
select is(pg_temp.manage('finish',:'ticket')->>'appEnvironmentId',:'ticket'::jsonb->>'appEnvironmentId','reconciliation finishes same reservation');
rollback to create_branch;
update amux.app_environments set lifecycle='recycled' where id=:'id';
select throws_ok($$select pg_temp.manage('reserve','{"name":"共享","branch":"main","idempotencyKey":"two"}')$$,'PT409',null,'recycled name retained');
select pg_temp.manage('reserve','{"name":"third","branch":"main","idempotencyKey":"three"}');
select throws_ok($$select pg_temp.manage('reserve','{"name":"fourth","branch":"main","idempotencyKey":"four"}')$$,'PT409',null,'pending and recycled count');
select ok(not has_function_privilege('authenticated','amux.manage_app_environment(uuid,uuid,text,jsonb)','execute'),'private RPC');
select * from finish();
rollback;
