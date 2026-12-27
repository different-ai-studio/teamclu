-- a1_fence M2 / T07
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
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,visibility) values
(:'a',:'team',:'actor','A','a1-a','static_web',:'org','personal'),
(:'b',:'team',:'actor','B','a1-b','static_web',:'org','personal');
select amux.insert_app_environment(:'a','initial',null) as env \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,source_revision,phase)
 values (:'a',:'env','baseline','active');
-- End race fixture
select ok(not has_function_privilege('authenticated','amux.commit_environment_deploy(uuid,bigint,jsonb)','execute'),'service only');
select ok(not has_function_privilege('service_role','amux.commit_environment_deploy(uuid,bigint,jsonb)','execute')
  and has_function_privilege('service_role','amux.finalize_environment_deploy(uuid,bigint,jsonb)','execute'),
  'service role cannot bypass proof');
select amux.reserve_environment_deploy(:'a',:'env',null,'first',gen_random_uuid()) as op \gset
select throws_ok(format('select amux.reserve_environment_deploy(%L,%L,null,%L,gen_random_uuid())',:'a',:'env','second'),'55000','lifecycle_conflict','second preflight');
select throws_ok(format('select amux.begin_app_lifecycle(%L,%L)',:'a','undeploy'),'55000','lifecycle_conflict','uninstall cannot overtake');
select throws_ok(format('select amux.begin_app_lifecycle(%L,%L)',:'a','delete'),'55000','lifecycle_conflict','delete cannot overtake');
select ok(amux.cancel_app_deploy_preflight(:'a','first'),'cancel');
select is((select status from amux.app_environment_deployments where environment_id=:'env'),'cancelled','cancel recorded');
select throws_ok(format('select amux.begin_app_lifecycle(%L,%L,%L)',:'a','deploy','first'),'55000','stale_environment_operation','unknown token rejected');
select amux.reserve_environment_deploy(:'a',:'env',null,'timeout',gen_random_uuid()) as late \gset
update amux.app_lifecycle_operations set lease_until=now()-interval '1 minute' where id=:'late';
select throws_ok(format('select amux.begin_app_lifecycle(%L,%L,%L)',:'a','deploy','timeout'),'55000','stale_environment_operation','expired reservation');
select gen_random_uuid() as attempt \gset
select amux.reserve_environment_deploy(:'a',:'env','timeout','active',:'attempt') as op \gset
select is(amux.reserve_environment_deploy(:'a',:'env','active','active',:'attempt'),:'op'::uuid,'same preflight reuses op');
select is(amux.begin_app_lifecycle(:'a','deploy','active')->>'id',:'op','begin consumes reservation');
select ok(not amux.cancel_app_deploy_preflight(:'a','active'),'cannot cancel after start');
update amux.apps set fc_status='awaiting_build',fc_function_name='fixture',fc_region='cn-hangzhou' where id=:'a';
select amux.reserve_environment_function(:'op',3,'123','cn-hangzhou','fixture',null);
select jsonb_build_object('account','123','region','cn-hangzhou','profile',null,'instance','db-a',
  'endpoints','admin-a.test:5432/runtime-a.test:5432','database','tc_org_'||replace(:'org','-',''),
  'schema','app_a1_a_'||replace(:'a','-',''),'role','app_'||replace(:'a','-','_'),
  'reader','app_sql_'||replace(:'a','-','_')) pgpin \gset
select ok(not has_function_privilege('authenticated','amux.reserve_environment_database(uuid,bigint,jsonb)','execute'),
  'clients cannot reserve a database');
select throws_ok(format('select amux.reserve_environment_database(%L,2,%L)',:'op',:'pgpin'),
 '55000','stale_environment_operation','stale owner cannot allocate database');
select throws_ok(format('select amux.reserve_environment_database(%L,3,%L)',:'op',:'pgpin'::jsonb||'{"role":"wrong"}'),
 '55000','database_binding_conflict','wrong database path rejected');
select amux.reserve_environment_database(:'op',3,:'pgpin');
select amux.reserve_environment_database(:'op',3,:'pgpin');
select is((select count(*) from amux.app_environment_bindings where environment_id=:'env'
 and purpose in ('database','schema','role')),4::bigint,'idempotent database reservation precedes DDL');
select throws_ok(format('select amux.reserve_environment_database(%L,3,%L)',:'op',:'pgpin'::jsonb||'{"instance":"db-b"}'),
 '55000','database_binding_conflict','cannot change RDS instance under one profile');
select throws_ok(format('select amux.reserve_environment_database(%L,3,%L)',:'op',:'pgpin'::jsonb||'{"endpoints":"b:5432/b:5432"}'),
 '55000','database_binding_conflict','cannot change connection endpoint under one instance');
select is((select external_id from amux.app_environment_bindings where environment_id=:'env' and purpose='function_address'),
 'fixture','first deploy exclusively reserves its address before provider writes');
update amux.apps set fc_status='deploying' where id=:'a';
select throws_ok(format('select amux.finish_app_lifecycle(%L,%L)',:'op','active'),'55000','stale_environment_operation','legacy finish cannot unlock');
select throws_ok(format('update amux.apps set fc_status=''live'',deploy_token=null where id=%L',:'a'),'55000','stale_environment_operation','direct finalize cannot bypass');
select jsonb_build_object('attempt',:'attempt','token','active','requestHash',repeat('c',64),'status','succeeded',
 'functionBinding',jsonb_build_object('name','fixture','id','fn1','log','project/store','account','123','region','cn-hangzhou'),
 'revision',repeat('a',40),'deployment',jsonb_build_object('fc_status','live','fc_endpoint','https://fixture.invalid','runtime','node',
 'deployed_auth_mode','none','deployed_type','static_web','uses_app_code_domain',false,'start_spec','{}'::jsonb,
 'git_commit_sha',repeat('a',40))) as result \gset
select throws_ok(format('select amux.commit_environment_deploy(%L,2,%L)',:'late',:'result'),'55000','stale_environment_operation','late callback after takeover');
select throws_ok(format('select amux.commit_environment_deploy(%L,2,%L)',:'op',:'result'),'55000','stale_environment_operation','wrong generation');
select throws_ok(format('select amux.commit_environment_deploy(%L,3,%L)',:'op',:'result'),
  '55000','stale_environment_operation','unscoped ZIP cannot commit');
update amux.app_lifecycle_operations set snapshot=snapshot||jsonb_build_object('archiveAttemptId',:'attempt') where id=:'op';
select throws_ok(format('select amux.finalize_environment_deploy(%L,3,%L)',:'op',:'result'::jsonb-'functionBinding'),
  '55000','invalid_function_binding','missing provider identity cannot commit');
select throws_ok(format('select amux.finalize_environment_deploy(%L,3,%L)',:'op',
  jsonb_set(:'result'::jsonb,'{functionBinding,name}','"wrong"')),'55000','invalid_function_binding','name conflict rolls back');
select is(amux.finalize_environment_deploy(:'op',3,:'result')->>'fc_status','live','atomic finalize');
select is(amux.finalize_environment_deploy(:'op',3,:'result')->>'fc_status','live','identical callback');
select is((select external_id from amux.app_environment_bindings where environment_id=:'env' and purpose='function'),
  'fn1','confirmed first deploy pins provider id exactly once');
select is(amux.replay_environment_deploy(:'a',:'env','active',repeat('c',64))->>'id',:'a','replay exact client request');
select is(amux.replay_environment_deploy(:'a',:'env','active',repeat('b',64)),null::jsonb,'changed request denied');
select throws_ok(format('select amux.commit_environment_deploy(%L,3,%L)',:'op',:'result'::jsonb||'{"status":"failed"}'),'55000','stale_environment_operation','late failure rejected');
select gen_random_uuid() as failed \gset
select amux.reserve_environment_deploy(:'a',:'env',null,'retry',:'failed','live') as retry \gset
select amux.begin_app_lifecycle(:'a','deploy','retry') is not null as started \gset
update amux.apps set fc_status='awaiting_build' where id=:'a';
update amux.apps set fc_status='deploying' where id=:'a';
select amux.commit_environment_deploy(:'retry',4,jsonb_build_object('token','retry','attempt',:'failed','status','failed'));
select ok((select current_deployment_id=:'attempt' and latest_attempt_id=:'failed' from amux.app_environments where id=:'env'),'failed deploy preserves live deployment');
select is((select status from amux.app_environment_deployments where id=:'failed'),'failed','failed attempt');
select ok((select deploy_token is null and fc_endpoint='https://fixture.invalid' from amux.apps where id=:'a'),'failure clears token only');
select amux.reserve_environment_deploy(:'a',:'env',null,'daemon',gen_random_uuid(),'deploy_error') as daemon \gset
select amux.begin_app_lifecycle(:'a','deploy','daemon') is not null as started \gset
update amux.apps set fc_status='awaiting_build' where id=:'a';
update amux.apps set fc_status='deploy_error' where id=:'a' and deploy_token='daemon';
select is((select status from amux.app_lifecycle_operations where id=:'daemon'),'succeeded','build failure closes lifecycle');
update amux.app_environment_deployments set generation=0 where id=:'attempt';
update amux.app_environment_migrations set checkpoint='{"recovery":"missing"}' where app_id=:'a';
select ok(not (select recoverable from amux.app_environment_deployments where id=:'attempt'),'historical deployment is not rebuildable');
select amux.reserve_environment_deploy(:'a',:'env',null,'cancelled',gen_random_uuid(),'deploy_error') as cancelled \gset
select ok(amux.cancel_app_deploy_preflight(:'a','cancelled'),'first replacement may be cancelled without a recovery point');
select gen_random_uuid() as next_attempt \gset
select amux.reserve_environment_deploy(:'a',:'env',null,'replace',:'next_attempt','deploy_error') as replacement \gset
select is(amux.reserve_environment_deploy(:'a',:'env','replace','replace',:'next_attempt','deploy_error'),:'replacement'::uuid,
 'same-operation reservation retry stays idempotent');
select amux.begin_app_lifecycle(:'a','deploy','replace') is not null as started \gset
update amux.apps set fc_status='awaiting_build' where id=:'a';
select throws_ok(format('select amux.assert_environment_fence(%L,%L,%L,6)',:'a',:'env',:'replacement'),
 '55000','stale_environment_operation','stale generation cannot replace the imported deployment');
update amux.apps set fc_status='deploying' where id=:'a';
update amux.app_lifecycle_operations set snapshot=snapshot||jsonb_build_object('archiveAttemptId',:'next_attempt') where id=:'replacement';
select is(amux.finalize_environment_deploy(:'replacement',7,:'result'::jsonb||
 jsonb_build_object('attempt',:'next_attempt','token','replace','requestHash',repeat('d',64)))->>'fc_status','live',
 'first replacement succeeds without recovery evidence');
select is((select current_deployment_id from amux.app_environments where id=:'env'),:'next_attempt'::uuid,'replacement becomes current');
select ok(not (select recoverable from amux.app_environment_deployments where id=:'attempt'),'replacement does not upgrade historical recoverability');
select amux.begin_app_lifecycle(:'a','undeploy')->>'id' as un \gset
select amux.claim_app_undeploy(:'un')->>'lease_owner' as owner \gset
update amux.app_lifecycle_operations set lease_until=now()-interval '1 minute' where id=:'un';
select amux.claim_app_undeploy(:'un')->>'lease_owner' as current_owner \gset
select isnt(:'owner'::uuid,:'current_owner'::uuid,'lease rotates');
select throws_ok(format('select amux.finish_app_undeploy(%L,%L,''{}'')',:'un',:'owner'),'55000','lifecycle_conflict','late worker rejected');
select amux.finish_app_undeploy(:'un',:'current_owner','{"httpTrigger":{},"function":{},"artifact":{},"oauthClient":{},"originDomain":{}}');
select is((select current_deployment_id from amux.app_environments where id=:'env'),null::uuid,'uninstalled clears the current pointer');
select is((select count(*) from amux.app_environment_bindings where environment_id=:'env' and purpose='function'),
  0::bigint,'retired function cannot be reused');
select is((select count(*) from amux.app_environment_bindings where environment_id=:'env'
  and account_id='123' and ((purpose='log' and external_id='project/store' and subpath='fixture')
    or (purpose='function_address' and external_id='fixture'))),2::bigint,'uninstall retains log and account pins');
savepoint competing;
select amux.insert_app_environment(:'b','initial',null) as other_env \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,source_revision,phase)
 values (:'b',:'other_env','baseline','active');
select amux.reserve_environment_deploy(:'b',:'other_env',null,'competing',gen_random_uuid()) as competing \gset
select amux.begin_app_lifecycle(:'b','deploy','competing') is not null as started \gset
update amux.apps set fc_status='awaiting_build',fc_function_name='fixture',fc_region='cn-hangzhou' where id=:'b';
select throws_ok(format('select amux.reserve_environment_function(%L,1,%L,%L,%L,null)',:'competing','123','cn-hangzhou','fixture'),
  '55000','conflicting_function_binding','uninstalled name still belongs to original environment');
rollback to competing;
select amux.reserve_environment_deploy(:'a',:'env',null,'abandoned',gen_random_uuid(),'uninstalled') as abandoned \gset
select amux.begin_app_lifecycle(:'a','deploy','abandoned') is not null as started \gset
savepoint reinstall;
update amux.apps set fc_status='awaiting_build' where id=:'a';
select lives_ok(format('select amux.reserve_environment_function(%L,%s,%L,%L,%L,null)',:'abandoned',
  (select generation from amux.app_environments where id=:'env'),'123','cn-hangzhou','fixture'),'owner may reinstall');
rollback to reinstall;
update amux.app_lifecycle_operations set lease_until=now()-interval '1 minute' where id=:'abandoned';
select amux.reserve_environment_deploy(:'a',:'env','abandoned','after',gen_random_uuid(),'uninstalled') as after \gset
select ok(amux.cancel_app_deploy_preflight(:'a','after'),'uninstalled can redeploy after abandoned handle issuance');
select throws_ok(format('delete from amux.apps where id=%L',:'a'),'55000','lifecycle_conflict','direct delete blocked');
select amux.begin_app_lifecycle(:'a','delete')->>'id' as del \gset
select throws_ok(format('insert into amux.app_env_vars(app_id,key,value) values(%L,''KEY'',''value'')',:'a'),'55000','lifecycle_conflict','no config during delete');
update amux.app_lifecycle_operations set status='running',in_flight=true where id=:'del';
delete from amux.apps where id=:'a';
select is((select count(*) from amux.app_environments where id=:'env'),0::bigint,'whole graph deleted');
-- Copy admission and Stage 2A share the same app lock. Gateway identity
-- has no relationship to the A1 environment ID.
update amux.apps set copy_deployment_pending=true,fc_function_name='fixture-b' where id=:'b';
select amux.insert_app_environment(:'b','initial',null) as eb, gen_random_uuid() as gateway, gen_random_uuid() as build \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,source_revision,phase) values (:'b',:'eb','baseline','active');
select throws_ok(format('select amux.reserve_environment_deploy(%L,%L,null,%L,gen_random_uuid())',:'b',:'eb','blocked'),
 '55000','lifecycle_conflict','Copy pending blocks admission');
select ok(amux.confirm_app_copy_deployment(:'b',:'creator'),'authorized Copy confirmation');
insert into amux.app_api_environments(id,name) values (:'gateway','fixture');
select amux.app_api_ensure_caller(:'gateway',:'b','fixture','synthetic') is not null as created \gset
select amux.reserve_environment_deploy(:'b',:'eb',null,'gateway',:'build') as opb \gset
select amux.begin_app_lifecycle(:'b','deploy','gateway') is not null as started \gset
update amux.app_lifecycle_operations set snapshot=snapshot||jsonb_build_object('archiveAttemptId',:'build') where id=:'opb';
update amux.apps set fc_status='awaiting_build' where id=:'b';
update amux.apps set fc_status='deploying' where id=:'b';
select jsonb_build_object('token','gateway','attempt',:'build','status','succeeded','requestHash',repeat('c',64),'revision',repeat('a',40),
 'deployment',(:'result'::jsonb->'deployment')||jsonb_build_object('deployed_revision',repeat('a',40),'env_deployed_at',now()),
 'gateway',jsonb_build_object('p_environment_id',:'gateway','p_user_id',:'creator','p_function_name','fixture-b','p_build_revision',repeat('a',40),
 'p_caller',jsonb_build_object('id',id,'revision',credential_revision,'ciphertextHash',encode(sha256(convert_to('synthetic','UTF8')),'hex')),
 'p_evidence',jsonb_build_object('functionId','fixture','deployMarker',md5('fixture'),'artifactKind','fc-zip-checksum','artifactIdentity','1234567890')))
 as receipt from amux.app_api_callers where app_id=:'b' \gset
select throws_ok(format('select amux.commit_environment_deploy(%L,1,%L)',:'opb',jsonb_set(:'receipt','{gateway,p_function_name}','"other"')),
 'PT409','app_api_deployment_attempt_mismatch','gateway refuses mismatched receipt');
select is((select current_deployment_id from amux.app_environments where id=:'eb'),null::uuid,'receipt failure rolls back projection');
select amux.commit_environment_deploy(:'opb',1,:'receipt');
select ok(exists(select from amux.app_api_stage_one_deploy_receipts r join amux.app_environments e on e.current_deployment_id=r.attempt_id
 where r.environment_id=:'gateway' and e.id=:'eb' and r.operation_id=:'opb'),'gateway receipt and environment commit agree');

-- A first ZIP write was independently reconciled and removed. The operator
-- closes only that attempt via the service RPC before the same app retries.
update amux.app_environment_creation set enabled=true where singleton;
insert into amux.apps(team_id,created_by_actor_id,name,slug,type,org_id,visibility,provision_status)
values (:'team',:'actor','Recovery','a1-recovery','static_web',:'org','personal','ready')
returning id as recover_app \gset
select id as recover_env, code as recover_name from amux.app_environments where app_id=:'recover_app' \gset
select amux.reserve_environment_deploy(:'recover_app',:'recover_env',null,'early',gen_random_uuid()) as early \gset
select ok(amux.cancel_app_deploy_preflight(:'recover_app','early'),'first reservation released');
select gen_random_uuid() as zip_attempt \gset
select amux.reserve_environment_deploy(:'recover_app',:'recover_env',null,'zip',:'zip_attempt') as zip_op \gset
select amux.begin_app_lifecycle(:'recover_app','deploy','zip') is not null as started \gset
update amux.app_lifecycle_operations set snapshot=snapshot||jsonb_build_object('archiveAttemptId',:'zip_attempt') where id=:'zip_op';
update amux.apps set fc_status='awaiting_build',fc_function_name=:'recover_name',fc_region='cn-hangzhou' where id=:'recover_app';
select amux.reserve_environment_function(:'zip_op',2,'123','cn-hangzhou',:'recover_name',null);
update amux.apps set fc_status='deploying' where id=:'recover_app';
set local role service_role;
select amux.finalize_environment_deploy(:'zip_op',2,jsonb_build_object(
  'token','zip','attempt',:'zip_attempt','status','failed'))->>'fc_status' as closed_status \gset
reset role;
select is(:'closed_status'::text,'deploy_error'::text,'reconciled ZIP does not publish');
select ok((select status='failed' and finished_at is not null from amux.app_environment_deployments where id=:'zip_attempt'),
  'keeps failed attempt');
select ok((select status='succeeded' and not in_flight from amux.app_lifecycle_operations where id=:'zip_op'),
  'releases lifecycle operation');
select ok((select deploy_token is null and fc_function_name=:'recover_name' and default_environment_id=:'recover_env'
  from amux.apps where id=:'recover_app'),'keeps initial environment and name');
select ok(amux.reserve_environment_deploy(:'recover_app',:'recover_env',null,'again',gen_random_uuid(),'deploy_error')
  is not null,'same app can retry');
select ok((select generation=3 and current_deployment_id is null from amux.app_environments where id=:'recover_env'),
  'new generation has no false live version');
select * from finish();
rollback;
