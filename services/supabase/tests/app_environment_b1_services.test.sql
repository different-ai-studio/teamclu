begin;
select no_plan();
select has_function('amux','environment_operation',array['uuid','uuid','uuid','text','jsonb'],'environment operation RPC');
-- Begin B1 race fixture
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
create function pg_temp.op(e uuid,action text,body jsonb default '{}') returns jsonb language sql as $$
 select amux.environment_operation('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',e,action,body)
$$;
create function pg_temp.start(e uuid,k text,kind text default 'deploy') returns jsonb language sql as $$
 select pg_temp.op(e,'begin',jsonb_build_object('kind',kind,'expectedRevision',pg_temp.op(e,'read')->>'revision',
  'idempotencyKey',k,'token',k||e::text,'attemptId',gen_random_uuid(),'revision','abc'))
$$;
select code n,replace(id::text,'-','') suffix from amux.app_environments where id=:'et' \gset
select is(amux.read_app_environment_resources(:'a',:'et')->'app'->>'function_naming_mode','environment_code','secondary gets own runtime');
create function pg_temp.claim(e uuid,f jsonb,n text) returns jsonb language plpgsql as $$
begin
 perform pg_temp.op(e,'upload',f);
 perform pg_temp.op(e,'uploaded',f||jsonb_build_object('fc_function_name',n,'fc_region','cn-hangzhou'));
 perform amux.pin_environment_address(e,'123','cn-hangzhou',n,null,(f->>'generation')::bigint);
 return f||jsonb_build_object('requestHash',repeat('a',64),'revision','abc');
end $$;
create function pg_temp.result(n text) returns jsonb language sql as $$
 select jsonb_build_object('status','succeeded','deployment',jsonb_build_object('runtime','container','fc_endpoint','https://fixture.invalid','fc_status','live','git_commit_sha','abc'),
 'functionBinding',jsonb_build_object('name',n,'id',n,'triggerId','http-'||n,'account','123','region','cn-hangzhou'))
$$;
select ok(not has_function_privilege('authenticated','amux.runtime_entry(uuid,uuid,uuid)','execute'),'private snapshot');
select is(amux.runtime_entry(:'a',:'et',null),null,'no receipt');
select pg_temp.claim(:'et',pg_temp.start(:'et','test'),:'n') c \gset
select pg_temp.op(:'et','claim',:'c');
select pg_temp.op(:'et','finish',:'c'::jsonb||pg_temp.result(:'n'));
select has_column('amux','app_cron_jobs','environment_id','cron ownership');
select has_column('amux','app_actions','environment_id','action ownership');
select is(amux.environment_service(:'admin',:'a',:'et','admin','{"storage_quota_bytes":123}'::jsonb)->'projection'->>'storage_quota_bytes','123','target quota');
select isnt(amux.runtime_app(:'a',:'ea')::text,amux.runtime_app(:'a',:'et')::text,'independent projections');
select is((amux.runtime_app(:'a',:'ea')).storage_quota_bytes,null,'initial quota');
insert into amux.app_cron_jobs(app_id,environment_id,name,schedule_expr,path) values(:'a',:'ea','sample','* * * * *','/same');
insert into amux.app_cron_jobs(app_id,environment_id,name,schedule_expr,path) values(:'a',:'et','sample','* * * * *','/same') returning id job \gset
select ok(not enabled,'new cron off') from amux.app_cron_jobs where id=:'job';
select is(amux.claim_environment_cron(:'a',:'ea',:'job',null,null,:'admin'),null,'wrong job scope');
select is(amux.claim_environment_cron(:'a',:'et',:'job',null,null,gen_random_uuid()),null,'manual run rechecks admin');
select ok(amux.claim_environment_cron(:'a',:'et',:'job',null,null,:'admin') is not null,'manual run matches receipt');
select amux.claim_environment_cron(:'a',:'et',:'job',null,null,:'admin')->>'claimId' proof1 \gset
select ok(amux.issue_cron_entry(:'proof1',:'a',:'et',:'job',repeat('a',64)),'issue once');
select ok(not amux.issue_cron_entry(:'proof1',:'a',:'et',:'job',repeat('b',64)),'cannot replace proof');
select ok(not amux.redeem_cron_entry(:'proof1',:'a',:'ea',:'job',repeat('a',64)),'reject sibling');
select ok(not amux.redeem_cron_entry(:'proof1',:'a',:'et',gen_random_uuid(),repeat('a',64)),'reject other job');
select ok(not amux.redeem_cron_entry(:'proof1',:'a',:'et',:'job',repeat('b',64)),'reject altered request');
select ok(amux.redeem_cron_entry(:'proof1',:'a',:'et',:'job',repeat('a',64)),'redeem live claim');
select ok(not amux.redeem_cron_entry(:'proof1',:'a',:'et',:'job',repeat('a',64)),'reject replay');
select amux.claim_environment_cron(:'a',:'et',:'job',null,null,:'admin')->>'claimId' proof2 \gset
select ok(amux.issue_cron_entry(:'proof2',:'a',:'et',:'job',repeat('a',64)),'issue expiry fixture');
update amux.environment_cron_claims set consumed_at=now()-interval '61 seconds' where id=:'proof2';
select ok(not amux.redeem_cron_entry(:'proof2',:'a',:'et',:'job',repeat('a',64)),'reject expired');
select ok(not has_function_privilege('authenticated','amux.issue_cron_entry(uuid,uuid,uuid,uuid,text)','EXECUTE')
  and not has_function_privilege('anon','amux.redeem_cron_entry(uuid,uuid,uuid,uuid,text)','EXECUTE'),'service only');
select is(amux.runtime_entry(:'a',:'et',null)->>'storage_quota_bytes','123','runtime sees only own quota');
select amux.claim_environment_cron(:'a',:'et',:'job',null,null,:'admin')->>'claimId' proof3 \gset
select ok(amux.issue_cron_entry(:'proof3',:'a',:'et',:'job',repeat('c',64)),'issue before policy change');
select is(amux.environment_service(:'admin',:'a',:'et','admin',null)->>'authRevision','0','quota writes preserve auth revision');
select throws_ok(format('select amux.environment_service(%L,%L,%L,%L,%L)',:'admin',:'a',:'et','admin',
 '{"auth_mode":"platform"}'),'PT409',null,'missing auth snapshot denied');
select amux.environment_service(:'admin',:'a',:'et','admin','{"auth_mode":"platform","expected_auth_revision":"0"}');
select ok(not amux.redeem_cron_entry(:'proof3',:'a',:'et',:'job',repeat('c',64)),'explicit login invalidates proof');
select throws_ok(format('select amux.environment_service(%L,%L,%L,%L,%L)',:'admin',:'a',:'et','admin',
 '{"auth_scope":"paths","expected_auth_revision":"1"}'),'22023',null,'merged paths need a required rule');
select throws_ok(format('select amux.environment_service(%L,%L,%L,%L,%L)',:'admin',:'a',:'et','admin',
 '{"auth_rules":[],"expected_auth_revision":"0"}'),'PT409',null,'stale rules denied even for all scope');
select is(amux.runtime_entry(:'a',:'et',null)->>'auth_mode','platform','own authentication');
select isnt((amux.runtime_app(:'a',:'ea')).auth_mode,'platform','initial authentication unchanged');
select throws_ok(format('select amux.environment_service(%L,%L,%L,%L,null)',gen_random_uuid(),:'a',:'et','read'),'PT404',null,'unauthorized');
update amux.app_cron_jobs set enabled=true,next_run_at=now() where id=:'job';
select amux.claim_environment_cron(:'a',:'et',:'job',now(),now()+interval '1 minute')->>'claimId' claim1 \gset
select is(amux.claim_environment_cron(:'a',:'et',:'job',now(),now()+interval '1 minute'),null,'period cannot dispatch twice');
select ok(amux.consume_environment_cron(:'claim1',:'a',:'et',:'job'),'single dispatch');
select ok(not amux.consume_environment_cron(:'claim1',:'a',:'et',:'job'),'replay denied');
select amux.claim_environment_cron(:'a',:'et',:'job',null,null,:'admin')->>'claimId' claim2 \gset
update amux.app_environments set binding_revision=binding_revision+1 where id=:'et';
select ok(not amux.consume_environment_cron(:'claim2',:'a',:'et',:'job'),'old binding denied');

select pg_temp.claim(:'ea',pg_temp.start(:'ea','initial'),'receipt-a') ca \gset
select pg_temp.op(:'ea','claim',:'ca');
select pg_temp.op(:'ea','finish',:'ca'::jsonb||pg_temp.result('receipt-a'));
\set person '00000000-0000-0010-0000-000000000401'
\set agent '00000000-0000-0010-0000-000000000499'
\set agent_user '00000000-0000-0010-0000-000000000299'
insert into auth.users(id,email,aud,role,instance_id) values(:'agent_user','agent@test.invalid','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values(:'agent',:'team','agent',:'agent_user','Agent');
insert into amux.agents(id,owner_member_id,status) values (:'agent',:'person','active');
insert into amux.sessions(team_id,created_by_actor_id,mode,title) values(:'team',:'person','collab','Initial') returning id sa \gset
insert into amux.sessions(team_id,created_by_actor_id,mode,title) values(:'team',:'person','collab','Test') returning id st \gset
insert into amux.session_participants(session_id,actor_id) values(:'sa',:'person'),(:'sa',:'agent'),(:'st',:'person'),(:'st',:'agent');
select set_config('request.jwt.claims',json_build_object('sub',:'admin','role','authenticated')::text,true);
select amux.scoped_app_agent_enable(:'ea',:'a',:'sa',:'agent');
select amux.scoped_app_agent_enable(:'et',:'a',:'st',:'agent');
select amux.scoped_app_agent_set_server_actions(:'ea',:'a',true);
select amux.scoped_app_agent_set_server_actions(:'et',:'a',true);
select throws_ok(format('select amux.app_agent_disable(%L)',:'a'),'PT409',null,'unscoped bypass denied');
select throws_ok(format('select amux.scoped_app_agent_enable(%L,%L,%L,%L)',:'et',:'a',:'sa',:'agent'),'42501',null,'session cannot move');
select is((select outcome from amux.scoped_post_app_server_action(:'ea',:'a','sample','{}','same')),'created','initial action');
select is((select outcome from amux.scoped_post_app_server_action(:'et',:'a','sample','{}','same')),'created','different environment same client id');
select is((select outcome from amux.scoped_post_app_server_action(:'et',:'a','sample','{}','same')),'duplicate','same client id in one environment');
select id act from amux.app_actions where environment_id=:'et' and client_id='same' \gset
select is(amux.scoped_get_app_server_action(:'ea',:'a',:'act'),null,'sibling result invisible');
select throws_ok(format('select amux.scoped_ack_app_action(%L,%L,%L,%L)',:'ea',:'a',:'act','done'),'P0002',null,'sibling ack denied');
select is((select outcome from amux.scoped_post_app_action(:'et',:'a',:'admin','admin@test.invalid','sample','{}','same')),'created','page action separate');
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'a',:'agent','read');
select amux.set_app_environment_permission(:'admin',:'a',:'et',:'agent','none',binding_revision)
  from amux.app_environments where id=:'et';
select is((select outcome from amux.scoped_post_app_server_action(:'et',:'a','sample','{}','denied')),'agent_disabled','agent lost access');
select amux.manage_environment_cron(:'admin',:'a',:'et',null,'create',
  '{"name":"new","schedule_expr":"* * * * *","timezone":"UTC","path":"/same","headers":{},"method":"GET","timeout_ms":1000,"enabled":true}')->>'id' added \gset
select ok(not enabled,'creation ignores enable flag') from amux.app_cron_jobs where id=:'added';
select is(amux.manage_environment_cron(:'admin',:'a',:'ea',:'added','delete',null),null,'cannot delete a sibling job');
select throws_ok(format('select amux.manage_environment_cron(%L,%L,%L,%L,%L,null)',:'agent_user',:'a',:'et',:'added','delete'),
 'PT404',null,'lost access cannot mutate cron');
select ok(amux.manage_environment_cron(:'admin',:'a',:'et',:'added','delete',null) is not null,'authorized deletion');
insert into amux.app_cron_jobs(app_id,environment_id,name,schedule_expr,path)
 select :'a',:'et','blocked-'||i,'* * * * *','/blocked' from generate_series(1,50) i;
update amux.app_cron_jobs set enabled=true,next_run_at=now()-interval '1 hour' where path='/blocked';
update amux.app_cron_jobs set enabled=true,next_run_at=now() where environment_id=:'ea' returning id healthy \gset
select is((select count(*) from amux.due_environment_cron(now(),50) where path='/blocked'),50::bigint,'oldest batch is due before freeze');
insert into amux.app_cron_jobs(app_id,name,schedule_expr,path,enabled,next_run_at)
 values(:'b','other','* * * * *','/other',true,now()+interval '1 second') returning id other_job \gset
savepoint offline;
update amux.app_environments set current_deployment_id=null where id=:'et';
select results_eq($$select id from amux.due_environment_cron(now()+interval '1 second',50)$$,
 array[:'healthy'::uuid,:'other_job'::uuid],'offline batch cannot starve same-app or other-app jobs');
rollback to offline;
update amux.app_environments set frozen=true where id=:'et';
select is(amux.claim_environment_cron(:'a',:'et',(select id from amux.app_cron_jobs where path='/blocked' limit 1),
 now()-interval '1 hour',now()+interval '1 minute'),null,'freeze between selection and claim blocks execution');
select is(amux.claim_environment_cron(:'a',:'et',:'job',null,null,:'admin'),null,'stale job');
select results_eq('select id from amux.due_environment_cron(now(),50)',array[:'healthy'::uuid],'50 blocked jobs cannot starve the next eligible job');
select ok(not has_function_privilege('authenticated','amux.due_environment_cron(timestamptz,integer)','execute'),'private scheduler');
select * from finish();
rollback;
