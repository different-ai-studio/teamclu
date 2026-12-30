begin;
select no_plan();
select has_table('amux','app_environment_fc_state','sticky FC mode');
select has_table('amux','app_environment_fc_versions','version ledger');
-- Begin C1 race fixture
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
update amux.app_environment_runtime set projection=projection||'{"fc_region":"cn-hangzhou"}' where environment_id=:'ea';
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,manager,external_id,generation)
 values(:'ea','function','123','cn-hangzhou','function:fn','legacy','fn',0);
select amux.pin_environment_address(:'ea','123','cn-hangzhou','receipt-a',null,0);
select jsonb_build_object('appId',:'a','environmentId',:'ea','functionName','receipt-a','functionId','fn',
 'accountId','123','region','cn-hangzhou') target, generation::text gen from amux.app_environments where id=:'ea' \gset
-- End C1 race fixture
create function pg_temp.fc(t jsonb,k text,g text) returns jsonb language sql as $$
 select amux.begin_fc_operation('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',
 (t->>'environmentId')::uuid,t,k,'request-'||k,g)
$$;
create function pg_temp.old_writer(e uuid,k text) returns jsonb language sql as $$
 select amux.environment_operation('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',
 e,'begin',jsonb_build_object('kind',k,'expectedRevision',amux.environment_operation(
 '00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',e,'read','{}')->>'revision',
 'idempotencyKey','old','token','legacy','attemptId',gen_random_uuid(),'revision','abc'))
$$;
select is(amux.read_fc_mode(:'a',:'ea'),'legacy','absence is legacy only for a verified target');
select throws_ok(format('select amux.read_fc_mode(%L,%L)',:'a',:'eb'),'PT404',null,'cross-app');
select throws_ok(format('select amux.read_fc_mode(%L,null)',:'a'),'PT404',null,'missing ID');
select throws_ok(format('select pg_temp.fc(%L,''adopt'',%L)',:'target'::jsonb||'{"functionId":"replacement"}',:'gen'),
 'PT409',null,'same name after recreation');
select throws_ok(format('select pg_temp.fc(%L,''adopt'',''999'')',:'target'),'PT409',null,'stale generation');
savepoint bad_binding;
update amux.app_environment_bindings set generation=999 where environment_id=:'ea' and purpose='function';
select throws_ok(format('select pg_temp.fc(%L,''adopt'',%L)',:'target',:'gen'),'PT409',null,'binding from future generation');
rollback to bad_binding;
savepoint missing_address;
delete from amux.app_environment_bindings where environment_id=:'ea' and purpose='function_address';
select throws_ok(format('select pg_temp.fc(%L,''adopt'',%L)',:'target',:'gen'),'PT409',null,'missing address');
rollback to missing_address;
savepoint busy;
select pg_temp.old_writer(:'ea','deploy');
select throws_ok(format('select pg_temp.fc(%L,''adopt'',%L)',:'target',(:'gen'::bigint+1)::text),'55000',null,'existing deploy owns environment');
rollback to busy;
savepoint protected;
update amux.app_environments set protected=true where id=:'ea';
select throws_ok(format('select pg_temp.fc(%L,''adopt'',%L)',:'target',:'gen'),'PT409',null,'protected');
rollback to protected;
savepoint frozen;
update amux.app_environments set frozen=true where id=:'ea';
select throws_ok(format('select pg_temp.fc(%L,''adopt'',%L)',:'target',:'gen'),'55000',null,'frozen');
rollback to frozen;
-- A permission change during provider preflight advances binding_revision only.
savepoint changed_access;
select binding_revision::text before_revision from amux.app_environments where id=:'ea' \gset
update amux.app_environments set binding_revision=binding_revision+1 where id=:'ea';
select binding_revision::text after_revision from amux.app_environments where id=:'ea' \gset
select ok(not has_function_privilege('authenticated','amux.begin_fc_adoption(uuid,uuid,uuid,jsonb,text,text,text)','execute'),
 'no direct client adoption');
set local role service_role;
select throws_ok(format('select amux.begin_fc_adoption(%L,%L,%L,%L,''old'',%L,%L)',
 '00000000-0000-0010-0000-000000000201',:'a',:'ea',:'target',:'gen',:'before_revision'),
 'PT409','snapshot_stale','binding-only drift rejects the old witness');
select is(amux.read_fc_mode(:'a',:'ea'),'legacy','rejected adoption rolls back sticky mode');
select lives_ok(format('select amux.begin_fc_adoption(%L,%L,%L,%L,''fresh'',%L,%L)',
 '00000000-0000-0010-0000-000000000201',:'a',:'ea',:'target',:'gen',:'after_revision'),
 'current binding succeeds without advancing generation on rejection');
reset role;
rollback to changed_access;
select ok(not has_function_privilege('authenticated','amux.begin_fc_operation(uuid,uuid,uuid,jsonb,text,text,text)','execute'),'no client bypass');
select ok(has_function_privilege((select proowner from pg_proc where oid='amux.begin_fc_operation(uuid,uuid,uuid,jsonb,text,text,text)'::regprocedure),
 'amux.environment_operation(uuid,uuid,uuid,text,jsonb)','execute'),'new owner may call old B1 definer');
set local role service_role;
select throws_ok('delete from amux.app_environment_fc_state','42501',null,'service cannot clear mode');
select throws_ok('insert into amux.app_environment_fc_versions default values','42501',null,'service cannot forge version');
select pg_temp.fc(:'target','adopt',:'gen') f \gset
select is(pg_temp.fc(:'target','adopt',:'gen'),:'f'::jsonb,'recover the original operation');
select is(amux.read_fc_mode(:'a',:'ea'),'adopting','sticky before provider write');
select throws_ok(format('select amux.finalize_environment_deploy(%L,%L,''{}'')',:'f'::jsonb->>'operationId',:'f'::jsonb->>'generation'),
 '55000','stale_environment_operation','old A1 finalize cannot commit adoption');
select throws_ok(format('select amux.begin_app_lifecycle(%L,''deploy'')',:'a'),'55000','lifecycle_conflict','A1 cannot reopen');
select is(amux.read_fc_mode(:'a',:'et'),'legacy','sibling unaffected');
select throws_ok(format('select pg_temp.old_writer(%L,''deploy'')',:'ea'),'55000',null,'cannot publish during adoption');
reset role;
select throws_ok(format('update amux.app_environments set desired_config_ref=''changed'' where id=%L',:'ea'),
 'PT409','fc_config_locked','pending adoption pins configuration');
select is((select count(*) from amux.app_environment_deployments where environment_id=:'ea'),0::bigint,'no synthetic deployment');
insert into amux.app_environment_fc_versions(app_id,environment_id,operation_id,account_id,region,function_id,function_name,source,status)
 values(:'a',:'ea',(:'f'::jsonb->>'operationId')::uuid,'123','cn-hangzhou','fn','receipt-a','adopt','publishing');
select throws_ok($$insert into amux.app_environment_fc_versions(
  app_id,environment_id,operation_id,account_id,region,function_id,function_name,source,status)
  select app_id,environment_id,operation_id,account_id,region,function_id,function_name,source,status
  from amux.app_environment_fc_versions$$,'23505',null,'one intent per publisher');
select throws_ok($$update amux.app_environment_fc_versions set version_id='LATEST'$$,'23514',null,'numeric version only');
select throws_ok(format('update amux.app_environment_fc_versions set app_id=%L',:'b'),'23503',null,'composite ownership');
-- Stand in for verified switch transaction (M2).
update amux.app_environment_fc_versions set version_id='1',status='serving',switched_at=clock_timestamp();
update amux.app_environment_fc_state set mode='stable' where environment_id=:'ea';
update amux.app_environment_operations set state='succeeded',finished_at=clock_timestamp() where environment_id=:'ea';
select is(amux.read_fc_mode(:'a',:'ea'),'stable','stable persists after operation');
select throws_ok(format('select pg_temp.old_writer(%L,''deploy'')',:'ea'),'PT409',null,'old image fails closed without pending lock');
savepoint idle_uninstall;
insert into amux.app_environment_deployments(environment_id,status,verified_at,finished_at)
 values(:'ea','succeeded',now(),now()) returning id live_deployment \gset
update amux.app_environments set current_deployment_id=:'live_deployment' where id=:'ea';
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,manager,external_id,generation)
 values(:'ea','trigger','123','cn-hangzhou','trigger:http-fixture','legacy','http-fixture',0);
select throws_ok(format('select pg_temp.old_writer(%L,''undeploy'')',:'ea'),'PT409','versioned_entry_required',
 'idle legacy uninstall cannot claim managed resources');
rollback to idle_uninstall;
select lives_ok(format('select pg_temp.old_writer(%L,''deploy'')',:'et'),'legacy sibling deploy');
savepoint rollback_test;
select pg_temp.fc(:'target','rollback',(:'f'::jsonb->>'generation')) rb \gset
select is(:'rb'::jsonb->>'attemptId',null,'rollback has no deploy attempt');
select throws_ok(format('select pg_temp.fc(%L,''gc'',%L)',:'target',:'rb'::jsonb->>'generation'),'55000',null,'rollback owns environment');
rollback to rollback_test;
select pg_temp.fc(:'target','gc',(:'f'::jsonb->>'generation')) gc \gset
select throws_ok(format('select pg_temp.old_writer(%L,''undeploy'')',:'ea'),'55000',null,'gc blocks undeploy');
select throws_ok(format('update amux.app_environment_operations set token=''illegal'' where id=%L',:'gc'::jsonb->>'operationId'),'23514',null,'non-deploy cannot own a token');
select * from finish();
rollback;
