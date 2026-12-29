begin;
select no_plan();
\i fixtures/app_api_1b.sql
\set agent '00000000-0000-0010-0000-000000000203'
\set actor '00000000-0000-0010-0000-000000000403'
insert into auth.users(id,email,aud,role,instance_id) values
 (:'agent','api-agent@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values(:'actor',:'team','agent',:'agent','API Agent');
insert into amux.agents(id,owner_member_id,status) values(:'actor','00000000-0000-0010-0000-000000000401','active');
select is(pg_temp.enroll('provider','p')#>>'{provider,state}','provisioning_key','provider not yet deployed');
insert into amux.app_api_writer_scope values(session_user,:'env');
select app_api_writer.app_api_key_claim('writer',30) job \gset
select ok(app_api_writer.app_api_key_complete((:'job'::jsonb->>'jobId')::uuid,(:'job'::jsonb->>'lease')::uuid,
 E'-----BEGIN PUBLIC KEY-----\nU1BLSQ==\n-----END PUBLIC KEY-----\n',repeat('w',43)),'writer commits key');
\i fixtures/app_api_confirm.sql
select ok(pg_temp.confirm(null,'unverified'),'projection alone');
\i fixtures/app_api_deploy.sql
insert into receipt_test_attempts
 select 'agent',pg_temp.stage_start(:'a','00000000-0000-0010-0000-000000000303','next-token'),
 '00000000-0000-0010-0000-000000000303','next-token';
select format('select pg_temp.stage_finish(''agent'',''a'','''',%L)',:'agent') finish_sql \gset
-- Agent creation installs an owner delegation. Remove it to isolate direct grants.
delete from amux.app_delegations where delegate_user_id=:'agent';
select throws_ok(:'finish_sql','PT403',null,'revoking delegation mid-deploy blocks the agent despite owner admin');
select ok(exists(select from receipt_test_attempts t join amux.app_lifecycle_operations o on o.id=t.operation
 join amux.apps a on a.id=o.app_id and a.deploy_attempt_id=t.attempt
 where t.label='agent' and o.in_flight and a.fc_status='deploying'),
 'rejected receipt leaves deployment in flight until FC failure cleanup');
select ok(not exists(select from amux.app_api_stage_one_deploy_receipts r join receipt_test_attempts t
 on t.attempt=r.attempt_id where t.label='agent'),'no receipt for rejected attempt');
select ok(not exists(select from amux.app_api_callers c join amux.apps a on a.id=c.app_id
 where a.id=:'a' and c.deployed_attempt_id=a.deploy_attempt_id),'no caller ACK for rejected attempt');
savepoint failure_cleanup;
select throws_ok(format('select amux.begin_app_lifecycle(%L,''deploy'',''next-token'')',:'a'),
 '55000','lifecycle_conflict','in-flight operation blocks blind redeploy');
-- Mirror the FC non-timeout PT403 cleanup. Completing the lifecycle frees the
-- deployment slot without certifying the rejected provider update.
update amux.apps set fc_status='deploy_error',provision_error='app_api_forbidden',
 deploy_use_app_code_domain=null,updated_at=clock_timestamp()
 where id=:'a' and deploy_token='next-token' and fc_status='deploying';
select amux.finish_app_lifecycle(operation,token) from receipt_test_attempts where label='agent';
select ok(exists(select from receipt_test_attempts t join amux.app_lifecycle_operations o on o.id=t.operation
 join amux.apps a on a.id=o.app_id where t.label='agent' and not o.in_flight and a.fc_status='deploy_error'),
 'failure cleanup closes lifecycle while retaining deploy_error');
select throws_ok(format('select pg_temp.stage_finish(''agent'',''a'','''',%L)',:'admin'),
 'PT409','app_api_deployment_attempt_mismatch','even an admin cannot finalize the rejected attempt');
insert into receipt_test_attempts
 select 'recovered',pg_temp.stage_start(:'a','00000000-0000-0010-0000-000000000304','admin-token'),
 '00000000-0000-0010-0000-000000000304','admin-token';
select is(pg_temp.stage_finish('recovered','a','',:'admin')->>'fc_status','live','administrator redeploys normally');
select is((select deployed_attempt_id from amux.app_api_callers where app_id=:'a'),
 (select attempt from receipt_test_attempts where label='recovered'),'caller ACK references the new attempt');
select ok(not exists(select from amux.app_api_stage_one_deploy_receipts r join receipt_test_attempts t
 on t.attempt=r.attempt_id where t.label='agent'),'recovery never backfills the rejected attempt');
rollback to failure_cleanup;
insert into amux.app_grants(app_id,principal_user_id,level) values(:'a',:'agent','write');
select throws_ok(:'finish_sql','PT403',null,'writer cannot finalize a credential deployment');
update amux.app_grants set level='admin' where principal_user_id=:'agent';
select throws_ok(format('select amux.app_api_stage_one_lock_admin(%L,%L)',:'a',:'agent'),'PT403',null,'human management restriction stays in place');
savepoint active;
update amux.agents set status='disabled' where id=:'actor';
select throws_ok(:'finish_sql','PT403',null,'disabled agent');
rollback to active;
update amux.members set status='disabled' where id='00000000-0000-0010-0000-000000000401';
select throws_ok(:'finish_sql','PT403',null,'disabled owner');
rollback to active;
select throws_ok(format('select pg_temp.stage_finish(''agent'',''a'',''secret'',%L)',:'agent'),'PT409',null,'mismatched credential still rejected');
select is(pg_temp.stage_finish('agent','a','',:'agent')->>'fc_status','live','active admin agent completes receipt');
rollback to active;
delete from amux.app_grants where principal_user_id=:'agent';
select throws_ok(:'finish_sql','PT403',null,'revoked admin cannot finish');
insert into amux.app_delegations(delegate_user_id,principal_user_id) values(:'agent',:'admin');
select is(pg_temp.stage_finish('agent','a','',:'agent')->>'fc_status','live','delegated admin may deploy');
select * from finish();
rollback;
