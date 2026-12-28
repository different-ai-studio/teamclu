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
savepoint activation;
insert into amux.app_forge_repos(app_id,remote_url,auth_kind) values(:'b','https://fixture.invalid/repo-b.git','gitea_deploy_key');
select amux.app_copy_scope(:'admin',:'b',:'dest',null,'implicit','Before B1','before-b1',null)->'source' implicit_scope \gset
select amux.app_copy_scope(:'admin',:'b',:'dest',null,'implicit','Before B1','before-b1',:'implicit_scope'::jsonb||
 jsonb_build_object('sha',repeat('a',40),'tree',repeat('b',40),'schemaRef',null,'repositoryId','17'))#>>'{job,id}' implicit_job \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','test','feature');
select results_eq(format('select amux.app_copy_scope(%L,%L,%L,null,''implicit'',''Before B1'',''before-b1'',null)#>>''{job,id}''',
 :'admin',:'b',:'dest'),array[:'implicit_job'],'same implicit request remains a status read across activation');
rollback to activation;
savepoint permissions;
\set delegate '00000000-0000-0010-0000-000000000202'
\set delegate_actor '00000000-0000-0010-0000-000000000402'
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'a',:'delegate_actor','admin');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values(gen_random_uuid(),:'dest','member',:'delegate','Delegate') returning id delegate_dest \gset
insert into amux.members(id,status) values(:'delegate_dest','active');
select amux.set_app_environment_permission(:'admin',:'a',:'et',:'delegate_actor','read',binding_revision)
 from amux.app_environments where id=:'et';
select is(amux.app_copy_scope(:'delegate',:'a',:'dest',:'et','d','D','d',null)#>'{source,variables}',
 '{}'::jsonb,'read override excludes all variables despite direct app admin');
select amux.set_app_environment_permission(:'admin',:'a',:'et',:'delegate_actor','write',binding_revision)
 from amux.app_environments where id=:'et';
select amux.app_copy_scope(:'delegate',:'a',:'dest',:'et','d','D','d',null)->'source' writable \gset
select is(:'writable'::jsonb->'variables','{"COLOR":"green"}'::jsonb,'write permits non-secret values');
select amux.app_copy_scope(:'delegate',:'a',:'dest',:'et','d','D','d',:'writable'::jsonb||
 jsonb_build_object('sha',repeat('a',40),'tree',repeat('b',40),'schemaRef',null,'repositoryId','17'))#>>'{job,id}' dj \gset
select amux.set_app_environment_permission(:'admin',:'a',:'et',:'delegate_actor','read',binding_revision)
 from amux.app_environments where id=:'et';
select throws_ok(format('select amux.app_copy_checked_source(%L,%L)',:'dj',:'delegate'),'22023','app_copy_source_changed','worker rejects downgraded export');
select amux.set_app_environment_permission(:'admin',:'a',:'et',:'delegate_actor','none',binding_revision)
 from amux.app_environments where id=:'et';
select throws_ok(format('select amux.app_copy_scope(%L,%L,%L,%L,''d'',''D'',''d'',null)',:'delegate',:'a',:'dest',:'et'),
 'PT404','app_copy_source_not_found','retry still requires visibility');
rollback to permissions;
savepoint stopped;
insert into amux.app_environment_cutovers(app_id,generation,initial_id,deployment,run_id,phase,
 source_revision,target_revision,api_revision,result_revision,activity_revision)
 values(:'a',1,:'ea','dev','fixture','active','s','t','a','r','v');
update amux.app_environment_cutovers set frozen=true where app_id=:'a';
select throws_ok(format('select pg_temp.start(%L)',:'et'),'PT409','lifecycle_conflict','effective emergency freeze before provider probe');
rollback to stopped;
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
savepoint replay;
update amux.app_environments set frozen=true where id=:'et';
select results_eq(format('select pg_temp.start(%L)#>>''{job,id}''',:'et'),array[:'job'],'frozen replay');
rollback to replay;
update amux.app_environments set branch=null where id=:'et';
select results_eq(format('select pg_temp.start(%L)#>>''{job,id}''',:'et'),array[:'job'],'unbound replay');
rollback to replay;
select amux.environment_operation(:'admin',:'a',:'et','begin',jsonb_build_object('kind','deploy',
 'expectedRevision',amux.environment_operation(:'admin',:'a',:'et','read','{}')->>'revision',
 'idempotencyKey','one','token','fixture','attemptId',gen_random_uuid(),'revision','abc'));
select results_eq(format('select pg_temp.start(%L)#>>''{job,id}''',:'et'),array[:'job'],'deploy replay');
rollback to replay;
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
