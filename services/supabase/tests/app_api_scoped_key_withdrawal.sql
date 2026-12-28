begin;
select no_plan();
select ok(not has_function_privilege(client,rpc,'execute'), client||' cannot execute '||rpc)
 from unnest(array['anon','authenticated','service_role']) client cross join unnest(array[
 'app_api_writer.app_api_scoped_key_can_append(uuid,uuid)',
 'app_api_writer.app_api_scoped_key_withdraw_claim(text,integer)',
 'app_api_writer.app_api_scoped_key_can_withdraw(uuid,uuid,uuid,uuid,uuid,text,text)',
 'app_api_writer.app_api_scoped_key_withdraw_complete(uuid,uuid,uuid,uuid,uuid,text,text,text)']) rpc;
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_1b.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','initial','main') returning id ea \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','initial','main') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select is(pg_temp.cutover(true,pg_temp.secret_check_id()),'enabled','enable scoped credentials');
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset
insert into amux.app_api_environments(name) values('secondary') returning id gw2 \gset
insert into amux.app_api_gateway_candidates values(:'a',:'ea',:'env'),(:'a',:'et',:'env'),(:'a',:'et',:'gw2');

insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 select gateway_environment_id,app_id,app_environment_id,'gateway.test' from amux.app_api_gateway_candidates;

select generation gen from amux.app_environments where id=:'et' \gset
select amux.app_api_issue_environment_caller(:'env',:'a',:'et',:'gen',gen_random_uuid(),gen_random_uuid(),'fixture') caller \gset
insert into amux.app_environment_deployments(environment_id,status,verified_at)
 values(:'et','succeeded',now()) returning id dep \gset
update amux.app_environments set current_deployment_id=:'dep' where id=:'et';
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,external_id)
 values(:'et','function','123','cn-hangzhou','function:fixture','fixture'),
       (:'et','trigger','123','cn-hangzhou','trigger:fixture','http-fixture');
select amux.app_api_reserve_scoped_key(:'gw2',:'team',:'a',:'et',gen_random_uuid(),1,generation,binding_revision) job
 from amux.app_environments where id=:'et' \gset
insert into amux.app_api_writer_scope values(session_user,:'gw2');
select app_api_writer.app_api_scoped_key_claim('uncertain',10) claim \gset
select (:'claim'::jsonb->>'jobId')::uuid jid,(:'claim'::jsonb->>'lease')::uuid prev,
 (:'claim'::jsonb->>'reservationId')::uuid rid,:'claim'::jsonb->>'keyId' kid \gset
select ok(app_api_writer.app_api_scoped_key_can_append(:'jid',:'prev'),'current lease can append');
select jsonb_build_object('kind','undeploy','idempotencyKey','off',
 'expectedRevision',amux.environment_operation(:'admin',:'a',:'et','read','{}')->>'revision') request \gset
select amux.environment_operation(:'admin',:'a',:'et','begin',:'request')->>'operationId' op \gset
select is(app_api_writer.app_api_scoped_key_can_append(:'jid',:'prev'),false,'suspension blocks delayed append');
select is(app_api_writer.app_api_scoped_key_withdraw_claim('worker',60),null,'suspension alone cannot authorize deletion');
\i fixtures/app_api_scoped_withdrawal.sql
select ok(pg_temp.publish_withdrawal(:'gw2'),'scoped gateway cleanup published');
select amux.app_api_scoped_withdrawal_challenges(:'op',:'gw2')->0 evidence \gset
select :'evidence'::jsonb->>'requestId' req \gset
select ok(amux.app_api_request_scoped_removal(:'evidence',clock_timestamp()),'FC requests exact removal');
savepoint superseded;
update amux.app_api_scoped_withdrawals set removal_requested_at=clock_timestamp()-interval '61 seconds'
 where request_id=:'req';
select is(app_api_writer.app_api_scoped_key_withdraw_claim('worker',60),null,'expired observation prevents deletion');
select is(amux.app_api_scoped_withdrawal_challenges(:'op',:'gw2')->0->>'removalRequestedAt',null,
 'expired removal handoff requires new observations');
rollback to superseded;
update amux.app_api_environments set generation=generation+1 where id=:'gw2';
select is(app_api_writer.app_api_scoped_key_withdraw_claim('worker',60),null,'unpublished generation blocks removal');
rollback to superseded;
update amux.app_api_scoped_withdrawals set removal_hash=repeat('a',64) where request_id=:'req';
select is(app_api_writer.app_api_scoped_key_withdraw_claim('worker',60),null,'different snapshot blocks removal');
rollback to superseded;
update amux.app_api_scoped_withdrawals set removal_generation=removal_generation+1 where request_id=:'req';
select is(app_api_writer.app_api_scoped_key_withdraw_claim('worker',60),null,'different generation blocks removal');
rollback to superseded;
update amux.app_api_writer_scope set environment_id=:'env';
select is(app_api_writer.app_api_scoped_key_withdraw_claim('worker',60),null,'gateway scope enforced');
update amux.app_api_writer_scope set environment_id=:'gw2';
select app_api_writer.app_api_scoped_key_withdraw_claim('worker',60) task \gset
select is(:'task'::jsonb-'lease',jsonb_build_object('jobId',:'jid','operationId',:'op','requestId',:'req',
 'reservationId',:'rid','keyId',:'kid','version',2,'gatewayEnvironmentId',:'gw2','thumbprint',null),
 'unknown append receives exact original job and withdrawal request');
select (:'task'::jsonb->>'lease')::uuid lease \gset
select is(app_api_writer.app_api_scoped_key_withdraw_claim('second',60),null,'exclusive lease');
select ok(app_api_writer.app_api_scoped_key_can_withdraw(:'jid',:'lease',:'op',:'req',:'rid',:'kid',null),'live request');
select is(app_api_writer.app_api_scoped_key_can_withdraw(:'jid',:'lease',gen_random_uuid(),:'req',:'rid',:'kid',null),
 false,'wrong operation');
select is(app_api_writer.app_api_scoped_key_can_withdraw(:'jid',:'lease',:'op',gen_random_uuid(),:'rid',:'kid',null),
 false,'wrong request');
select is(app_api_writer.app_api_scoped_key_can_withdraw(:'jid',:'lease',:'op',:'req',gen_random_uuid(),:'kid',null),
 false,'wrong reservation');
select is(app_api_writer.app_api_scoped_key_can_withdraw(:'jid',:'lease',:'op',:'req',:'rid','v1',null),
 false,'wrong key');
savepoint reissued;
update amux.app_api_scoped_withdrawals set removal_requested_at=clock_timestamp() where request_id=:'req';
select is(app_api_writer.app_api_scoped_key_withdraw_complete(:'jid',:'lease',:'op',:'req',:'rid',:'kid',null,'123'),
 false,'a reissued handoff invalidates the first lease even with the same request ID');
rollback to reissued;
update amux.app_api_scoped_withdrawals set writer_lease_until=now() where request_id=:'req';
select app_api_writer.app_api_scoped_key_withdraw_claim('retry',60)->>'lease' retry \gset
select is(app_api_writer.app_api_scoped_key_withdraw_complete(:'jid',:'lease',:'op',:'req',:'rid',:'kid',null,'123'),
 false,'expired writer cannot complete');
select is(app_api_writer.app_api_scoped_key_withdraw_complete(:'jid',:'retry',:'op',:'req',:'rid',:'kid',null,''),
 false,'must observe resourceVersion');
update amux.app_api_writer_scope set environment_id=:'env';
select is(app_api_writer.app_api_scoped_key_withdraw_complete(:'jid',:'retry',:'op',:'req',:'rid',:'kid',null,'123'),
 false,'wrong gateway cannot complete');
update amux.app_api_writer_scope set environment_id=:'gw2';
select ok(app_api_writer.app_api_scoped_key_withdraw_complete(:'jid',:'retry',:'op',:'req',:'rid',:'kid',null,'123'),
 'exact absence after retry');
select ok((select removed_at is not null and acknowledged_at is null and writer_resource_version='123'
 from amux.app_api_scoped_withdrawals where request_id=:'req'),'writer receipt alone never releases B1');
select is(app_api_writer.app_api_scoped_key_withdraw_claim('second',60),null,'completed jobs never reappear');
select * from finish();
rollback;
