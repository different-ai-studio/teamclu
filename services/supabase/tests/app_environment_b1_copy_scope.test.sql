begin;
select no_plan();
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
insert into amux.app_environments(app_id,name,branch) values(:'a','test','feature') returning id et \gset
insert into amux.app_environment_variables(app_id,environment_id,key,value) values(:'a',:'et','COLOR','green');
insert into amux.app_environment_variables(app_id,environment_id,key,is_secret,ciphertext)
 values(:'a',:'et','PASSWORD',true,'fixture-only');
insert into amux.app_forge_repos(app_id,remote_url,auth_kind) values(:'a','https://fixture.invalid/repo.git','gitea_deploy_key');
insert into amux.teams(id,slug,name,oid) values(gen_random_uuid(),'copy-team','Copy team',:'team') returning id dest \gset
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values(gen_random_uuid(),:'dest','member',:'admin','Copy actor') returning id member \gset
insert into amux.members(id,status) values(:'member','active');
select throws_ok(format('select amux.app_copy_enqueue(%L,%L,%L,''key'',''Copy'',''copy'')',:'admin',:'a',:'dest'),
 'PT409','app_environment_required','legacy enqueue cannot choose a sticky source');
select has_function('amux','app_copy_scope',array['uuid','uuid','uuid','uuid','text','text','text','jsonb'],'scoped admission');
create function pg_temp.start(e uuid, pin jsonb default null) returns jsonb language sql as $$
 select amux.app_copy_scope('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',
  (select id from amux.teams where slug='copy-team'),e,'key','Copy','copy',pin)
$$;
select throws_ok(format('select pg_temp.start(%L)',:'eb'),'PT404',null,'foreign environment');
savepoint orphan;
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator)
 values(:'et','schema','123','cn-hangzhou','schema:copy');
select is(pg_temp.start(:'et')->'source'->'databaseExpected','true'::jsonb,'a bound but offline schema cannot silently disappear');
rollback to orphan;
savepoint before_delete;
select amux.environment_recycle(:'admin',:'a',:'et','delete','{}');
select throws_ok(format('select pg_temp.start(%L)',:'et'),'PT404',null,'deleted environment refused');
rollback to before_delete;
select pg_temp.start(:'et')->'source' scope \gset
select is(:'scope'::jsonb->>'branch','feature','nondefault branch');
select is(:'scope'::jsonb->'variables','{"COLOR":"green"}'::jsonb,'only selected ordinary variables');
select :'scope'::jsonb||jsonb_build_object('sha',repeat('a',40),'tree',repeat('b',40),'schemaRef',null,'repositoryId','17') pin \gset
savepoint before_admission;
update amux.app_environment_variables set value='red' where environment_id=:'et' and key='COLOR';
select throws_ok(format('select pg_temp.start(%L,%L)',:'et',:'pin'),'22023','app_copy_source_changed','admission rechecks configuration');
rollback to before_admission;
select (pg_temp.start(:'et',:'pin')->'job'->>'id') job \gset
select is(pg_temp.start(:'et')->'job'->>'id',:'job','retry does not reread HEAD');
select throws_ok(format('select pg_temp.start(%L)',:'ea'),'23505','app_copy_idempotency_conflict','key includes selection');
select throws_ok(format('select amux.environment_recycle(%L,%L,%L,''delete'',''{}'')',:'admin',:'a',:'et'),'PT409',null,'in-flight copy blocks recycling');
insert into amux.app_cron_jobs(app_id,environment_id,name,schedule_expr,path)
 values(:'a',:'et','sample','* * * * *','/tick');
update amux.app_cron_jobs set enabled=true,next_run_at=now() where environment_id=:'et';
select lease_token token from amux.app_copy_claim(clock_timestamp()+interval '1 minute') \gset
select amux.app_copy_worker_checkpoint(:'job',:'token','snapshot_pinned',jsonb_build_object('sourceOrgId',:'team',
 'sourceSlug','receipt-a','sourceGitOwner','org','targetGitOwner','org','sourceCommitSha',repeat('a',40),
 'sourceInfraProfile',null,'targetInfraProfile',null),null) is not null;
select amux.app_copy_worker_checkpoint(:'job',:'token','snapshot_validated',jsonb_build_object('treeId',repeat('b',40)),null) is not null;
select amux.app_copy_worker_checkpoint(:'job',:'token','git_ready',jsonb_build_object('remoteUrl','ssh://git@example.invalid/target.git','targetCommitSha',repeat('c',40)),null) is not null;
select amux.app_copy_worker_checkpoint(:'job',:'token','schema_ready','{"schemaProvisioned":false}',null) is not null;
select amux.app_copy_worker_checkpoint(:'job',:'token','verified','{}',null) is not null;
savepoint verified;
update amux.app_environments set branch='other' where id=:'et';
select ok(amux.app_copy_status_authorized(:'job',:'admin'),'still authorized to read changed job status');
select throws_ok(format('select amux.app_copy_worker_publish(%L,%L)',:'job',:'token'),'22023','app_copy_source_changed','rebind rejected');
rollback to verified;
update amux.members set status='disabled' where id='00000000-0000-0010-0000-000000000401';
select ok(not amux.app_copy_status_authorized(:'job',:'admin'),'cannot see job after losing membership');
select throws_ok(format('select amux.app_copy_worker_publish(%L,%L)',:'job',:'token'),null,null,'revocation rejected');
rollback to verified;
select (amux.app_copy_worker_publish(:'job',:'token')).target_app_id target \gset
select is((select count(*) from amux.app_environments where app_id=:'target'),1::bigint,'one environment');
select ok(exists(select from amux.apps a join amux.app_environments e on e.app_id=a.id where a.id=:'target'
 and a.multi_environment_enabled_at is null and a.default_environment_id=e.id and a.default_work_environment_id=e.id
 and a.copy_deployment_pending and e.name='default' and e.branch='main' and e.id<>:'et'),'independent target awaiting first confirmation');
select is((select value from amux.app_env_vars where app_id=:'target' and key='COLOR'),'green','no default bleed');
select ok(not exists(select from amux.app_secrets where app_id=:'target') and not exists(select from amux.app_environment_gateways where app_id=:'target')
 and not exists(select from amux.app_environment_permissions where app_id=:'target'),'no credentials, gateways or overrides');
select ok(not exists(select from amux.app_cron_jobs where app_id=:'target' and enabled)
 and not exists(select from amux.app_env_vars where app_id=:'target' and key='PASSWORD')
 and not exists(select from amux.apps where id=:'target' and custom_domain is not null),'no active Cron, secret variables or domain');
select ok(not has_function_privilege('authenticated','amux.app_copy_scope(uuid,uuid,uuid,uuid,text,text,text,jsonb)','execute'),
 'service only');
select * from finish();
rollback;
