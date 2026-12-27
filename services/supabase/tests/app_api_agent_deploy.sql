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
select throws_ok(:'finish_sql','PT403',null,'owner admin alone cannot authorize an agent');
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
