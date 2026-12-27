begin;
select no_plan();
\i fixtures/app_api_catalog.sql

select has_function('amux','app_api_entry_evidence',array['uuid','uuid','uuid'],'provider entry evidence RPC');
select ok(not has_function_privilege('authenticated','amux.app_api_entry_evidence(uuid,uuid,uuid)','execute')
 and not has_function_privilege('anon','amux.app_api_entry_evidence(uuid,uuid,uuid)','execute')
 and has_function_privilege('service_role','amux.app_api_entry_evidence(uuid,uuid,uuid)','execute'),'service only');
create function pg_temp.entry() returns jsonb language sql as $$
 select amux.app_api_entry_evidence('00000000-0000-0010-0000-000000000201',
 '00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000101');
$$;
select pg_temp.entry() initial \gset
select is(:'initial'::jsonb - 'version',jsonb_build_object('teamId',:'team'::text,'appEnvironmentId',null,
 'namespaceReserved',false,'guardStatus',null),'unenrolled app has no provider proof or identifying details');
select is(pg_temp.entry(),:'initial'::jsonb,'stable snapshot');
select throws_ok(format('select amux.app_api_entry_evidence(%L,%L,%L)',:'writer',:'b',:'env'),'PT403',null,'writer denied');
select ok(exists(select from amux.apps where id=:'b' and visibility='personal'),'personal visibility with team link is supported');
savepoint unlinked;
delete from amux.app_links where app_id=:'a';
select throws_ok(format('select amux.app_api_entry_evidence(%L,%L,%L)',:'admin',:'a',:'env'),'PT404',null,'unlinked app hidden');
rollback to unlinked;
select throws_ok(format('select amux.app_api_entry_evidence(%L,gen_random_uuid(),%L)',:'admin',:'env'),'PT404',null,'missing app hidden');
savepoint permissions;
insert into amux.app_grants(app_id,principal_user_id,level) values(:'b',:'admin','admin');
select isnt(pg_temp.entry()->>'version',:'initial'::jsonb->>'version','administrative witness changed');
rollback to permissions;
delete from amux.actors where user_id=:'writer';
select throws_ok(format('select amux.app_api_entry_evidence(%L,%L,%L)',:'writer',:'b',:'env'),'PT404',null,'outside team hidden');
update amux.members set status='disabled' where id='00000000-0000-0010-0000-000000000401';
select throws_ok('select pg_temp.entry()','PT403',null,'membership lost');
rollback to permissions;
\set agent '00000000-0000-0010-0000-000000000203'
\set actor '00000000-0000-0010-0000-000000000403'
insert into auth.users(id,email,aud,role,instance_id) values
 (:'agent','api-agent@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values(:'actor',:'team','agent',:'agent','API Agent');
insert into amux.agents(id,owner_member_id,status) values(:'actor','00000000-0000-0010-0000-000000000401','active');
insert into amux.app_grants(app_id,principal_user_id,level) values(:'b',:'agent','admin');
select throws_ok(format('select amux.app_api_entry_evidence(%L,%L,%L)',:'agent',:'b',:'env'),'PT403',null,'agent admin denied');
select is(pg_temp.enroll('provider','p')#>>'{provider,state}','provisioning_key','provider not yet deployed');
insert into amux.app_api_writer_scope values(session_user,:'env');
select app_api_writer.app_api_key_claim('writer',30) job \gset
select ok(app_api_writer.app_api_key_complete((:'job'::jsonb->>'jobId')::uuid,(:'job'::jsonb->>'lease')::uuid,
 E'-----BEGIN PUBLIC KEY-----\nU1BLSQ==\n-----END PUBLIC KEY-----\n',repeat('w',43)),'writer commits key');
\i fixtures/app_api_confirm.sql
select ok(pg_temp.confirm(null,'unverified'),'projection alone');
\i fixtures/app_api_deploy.sql
select ok(pg_temp.confirm(:'attempt'),'probe accepted');
select pg_temp.entry() ready \gset
select ok(:'ready'::jsonb @> '{"namespaceReserved":true,"guardStatus":"probe_passed"}','current provider receipt');
savepoint drift;
update amux.app_api_enrollments set guard_status='risk_accepted' where role='provider';
select is(pg_temp.entry()->>'guardStatus','risk_accepted','waiver remains distinct from a passing probe');
rollback to drift;
update amux.app_api_enrollments set version=version+1 where role='provider';
select isnt(pg_temp.entry()->>'version',:'ready'::jsonb->>'version','provider version changes even when probe stays valid');
rollback to drift;
update amux.apps set deploy_token='redeploy' where id=:'b';
select is(pg_temp.entry()->>'guardStatus',null,'deployment in flight');
rollback to drift;
update amux.apps set deploy_attempt_id=gen_random_uuid() where id=:'b';
select is(pg_temp.entry()->>'guardStatus',null,'same revision, different attempt');
select isnt(pg_temp.entry()->>'version',:'ready'::jsonb->>'version','attempt invalidates snapshot');
rollback to drift;
update amux.apps set deployed_revision=repeat('c',40) where id=:'b';
select is(pg_temp.entry()->>'guardStatus',null,'old revision');
rollback to drift;
update amux.app_api_stage_one_deploy_receipts set public_key_thumbprint=repeat('x',43) where app_id=:'b';
select is(pg_temp.entry()->>'guardStatus',null,'old key receipt');
rollback to drift;
update amux.app_api_enrollments set state='suspended' where role='provider';
select is(pg_temp.entry()->>'guardStatus',null,'suspended provider');
rollback to drift;
insert into amux.app_api_environments(name,id) values('second',gen_random_uuid()) returning id alternate \gset
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state)
 values(:'alternate',:'team',:'b','caller','suspended');
select throws_ok('select pg_temp.entry()','PT409',null,'even disabled second gateway prevents implicit choice');
select throws_ok(format('select amux.app_api_entry_evidence(%L,%L,%L)',:'admin',:'b',:'alternate'),'PT409',null,'cannot borrow first proof');
rollback to drift;

savepoint no_mapping;
select amux.insert_app_environment(:'b','initial',null);
select throws_ok('select pg_temp.entry()','PT409',null,'missing mapping');
rollback to no_mapping;

create function pg_temp.publish_snapshot(routes jsonb) returns bigint language plpgsql as $$
declare j amux.app_api_jobs;
begin
 select * into strict j from amux.app_api_stage_one_publisher_direct_claim('00000000-0000-0010-0000-000000000101',60);
 perform amux.app_api_stage_one_publisher_snapshot(j.environment_id,j.id,j.generation,j.lease_token);
 perform amux.app_api_stage_one_publisher_prepare(j.environment_id,j.id,j.generation,j.lease_token,repeat('a',64));
 if not amux.app_api_stage_one_publisher_direct_finish(j.environment_id,j.id,j.generation,j.lease_token,
   true,repeat('a',64),null,routes) then raise exception 'missing ACK'; end if;
 return j.generation;
end $$;
select pg_temp.publish_snapshot('[]');
update amux.apps set provision_status='ready',fc_region='cn-hangzhou' where id=:'b';
select jsonb_build_object('disposition','ready','group','G1','branch',null,'warnings','[]'::jsonb,
 'current','{"auth":"platform","variablesRevision":null}'::jsonb,
 'historical',jsonb_build_object('id',:'attempt'::text,'revision',jsonb_build_object('kind','git','value',repeat('b',40)),
    'recovery','retained_instance'),
 'servingId',:'attempt'::text,'attemptId',:'attempt'::text,'attemptResult','success',
 'resources','[{"kind":"function","id":"provider-b","account":"123","region":"cn-hangzhou"}]'::jsonb) plan_input \gset
select amux.stage_app_environment(:'b',amux.app_environment_source_revision(:'b'),:'plan_input') eid \gset
select amux.stage_api_environment_edges(array[:'b'::uuid]);
select is(pg_temp.entry()->>'appEnvironmentId',null,'shadow uses legacy entry');
select amux.activate_app_environment(:'b',amux.app_environment_source_revision(:'b'),0,
 amux.app_environment_audit(:'b')->>'targetRevision',amux.app_environment_api_evidence(:'b')->>'revision',
 :'eid','dev','fixture');
select isnt((select current_deployment_id from amux.app_environments where id=:'eid'),:'attempt'::uuid,'shadow scopes local ID');
select pg_temp.entry() active \gset
select is(:'active'::jsonb->>'appEnvironmentId',:'eid','A1 fixed initial binding');
select is(:'active'::jsonb->>'guardStatus','probe_passed','current A1 deployment');
select isnt(:'active'::jsonb->>'version',:'ready'::jsonb->>'version','binding changes snapshot');
savepoint active;
delete from amux.app_api_stage_one_deploy_receipts where app_id=:'b';
select is(pg_temp.entry()->>'guardStatus',null,'A1 deployment without a current probe receipt cannot prove the guard');
rollback to active;
delete from amux.app_environment_bindings where environment_id=:'eid' and purpose='function_address';
select is(pg_temp.entry()->>'guardStatus',null,'missing function address invalidates proof');
select isnt(pg_temp.entry()->>'version',:'active'::jsonb->>'version','address changed');
rollback to active;
update amux.app_environment_bindings set external_id='replacement' where environment_id=:'eid' and purpose='function';
select is(pg_temp.entry()->>'guardStatus',null,'changed physical provider');
rollback to active;
update amux.app_environment_deployments set source_ref=gen_random_uuid()::text where environment_id=:'eid';
select is(pg_temp.entry()->>'guardStatus',null,'wrong source attempt');
rollback to active;
select 'legacy-adoption:'||repeat('c',64) adoption \gset
insert into amux.app_environment_deployments(id,environment_id,source_ref,idempotency_key,status,verified_at)
 values(amux.shadow_deployment_id(:'b',:'adoption'),:'eid',:'adoption','shadow:'||:'adoption','succeeded',now())
 returning id adopted \gset
update amux.app_environments set current_deployment_id=:'adopted',latest_attempt_id=null where id=:'eid';
select is(pg_temp.entry()->>'guardStatus',null,'verified adoption cannot replace current attempt');
rollback to active;
insert into amux.app_environment_deployments(id,environment_id,source_ref,idempotency_key,generation,status,verified_at)
 values(:'attempt',:'eid',repeat('b',40), :'attempt',2,'succeeded',now());
update amux.app_environments set current_deployment_id=:'attempt',latest_attempt_id=:'attempt',generation=2 where id=:'eid';
select is(pg_temp.entry()->>'guardStatus','probe_passed','native A1 deployment uses attempt as primary key');
rollback to active;
update amux.apps set multi_environment_enabled_at=now() where id=:'b';
select throws_ok('select pg_temp.entry()','PT409',null,'multi environment requires explicit identity');
rollback to active;
select amux.freeze_environment_writes(:'b','dev','fixture',:'eid',1);
select throws_ok('select pg_temp.entry()','PT409',null,'frozen');
select * from finish();
rollback;
