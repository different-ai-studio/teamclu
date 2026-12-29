begin;
select no_plan();
\i fixtures/app_api_b1_entrypoints.psql

select pg_get_userbyid(relowner) ack_owner from pg_class
 where oid='amux.app_api_deploy_scopes'::regclass \gset
select ok(proowner=:'ack_owner'::regrole and prosecdef,'ACK runs as the expected definer')
 from pg_proc where oid='amux.app_api_b1_withdrawal_ack(jsonb,uuid)'::regprocedure;
select ok(has_function_privilege('service_role',oid,'execute') and not exists(
   select from aclexplode(coalesce(proacl,acldefault('f',proowner)))
   where privilege_type='EXECUTE' and grantee not in (proowner,'service_role'::regrole)),
   'only service_role has an explicit non-owner ACK grant')
 from pg_proc where oid='amux.app_api_b1_withdrawal_ack(jsonb,uuid)'::regprocedure;
select ok(not has_function_privilege(r,'amux.app_api_b1_withdrawal_ack(jsonb,uuid)','execute'),
 r||' cannot inspect withdrawal receipts') from unnest(array['anon','authenticated']) r;

\i fixtures/app_api_b1_inventory.sql
\i fixtures/app_api_scoped_withdrawal.sql

select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'scope',gen_random_uuid()) edge \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ap',:'b',:'bt',:'op','GET',:'path',:'sibling',gen_random_uuid()) peer \gset
select ok(amux.app_api_revoke_environment_edge(:'actor',:'edge'),'target admin revokes Test -> Prod');
select is((amux.app_api_environment_identity(:'env',:'a',:'ea','caller')).reservation_id,:'rid'::uuid,
 'revoking one edge keeps the caller');
select ok(not exists(select from amux.app_api_scoped_withdrawals),'revoke starts no retirement');

insert into amux.app_environment_deployments(environment_id,status,verified_at)
 values(:'ea','succeeded',now()) returning id dep \gset
update amux.app_environments set current_deployment_id=:'dep' where id=:'ea';
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,external_id)
 values(:'ea','function','123','cn-hangzhou','function:fixture','fixture'),
       (:'ea','trigger','123','cn-hangzhou','trigger:fixture','http-fixture');
select amux.app_api_issue_environment_caller(:'other',:'a',:'ea',generation,gen_random_uuid(),gen_random_uuid(),'secondary')
 from amux.app_environments where id=:'ea';
select amux.app_api_reserve_scoped_key(:'other',:'team',:'a',:'ea',gen_random_uuid(),1,generation,binding_revision) job
 from amux.app_environments where id=:'ea' \gset
insert into amux.app_api_writer_scope values(session_user,:'other');
select app_api_writer.app_api_scoped_key_claim('uncertain',10) claim \gset

select jsonb_build_object('kind','undeploy','idempotencyKey','off',
 'expectedRevision',amux.environment_operation(:'admin',:'a',:'ea','read','{}')->>'revision') request \gset
select amux.environment_operation(:'admin',:'a',:'ea','begin',:'request') f \gset
select :'f'::jsonb->>'operationId' off_id \gset
select jsonb_build_object('teamId',:'team','appId',:'a','appEnvironmentId',:'ea','operationId',:'off_id',
 'generation',generation::text,'bindingRevision',binding_revision::text,'attemptId',attempt_id) fence
 from amux.app_environment_operations where id=:'off_id' \gset
select ok(pg_temp.publish_withdrawal(:'env'),'G1 published');
select ok(pg_temp.publish_withdrawal(:'other'),'G2 published');
select amux.app_api_scoped_withdrawal_challenges(:'off_id',:'env')->0 caller,
 amux.app_api_scoped_withdrawal_challenges(:'off_id',:'other') g2 \gset
select value key_proof from jsonb_array_elements(:'g2') where value->>'role'='provider' \gset
select value g2_caller from jsonb_array_elements(:'g2') where value->>'role'='caller' \gset

set local role service_role;
select is(amux.app_api_b1_withdrawal_ack(:'fence',:'env'),false,'no receipt yet');
select is(amux.app_api_confirm_scoped_withdrawal(:'caller'::jsonb||jsonb_build_object('gatewayEnvironmentId',:'other'),
 clock_timestamp()),false,'gateway substitution rejected');
select ok(amux.app_api_confirm_scoped_withdrawal(:'caller',clock_timestamp()),'G1 ACK');
select is(amux.app_api_confirm_scoped_withdrawal(:'caller',clock_timestamp()),false,'duplicate ACK rejected');
select ok(amux.app_api_b1_withdrawal_ack(:'fence',:'env'),'lost G1 response can be recovered');
select is(amux.app_api_b1_withdrawal_ack(:'fence',gen_random_uuid()),false,'empty queue proves nothing');
select is(amux.app_api_b1_withdrawal_ack(:'fence'::jsonb||jsonb_build_object(k,v),:'env'),false,'wrong '||k)
 from (values ('teamId',gen_random_uuid()::text),('appId',:'b'),('appEnvironmentId',:'ap'),
 ('generation','9007199254740993'),('bindingRevision','999'),('operationId',:'op'),('attemptId',:'dep')) t(k,v);
select ok(amux.app_api_confirm_scoped_withdrawal(:'g2_caller',clock_timestamp()),'G2 caller only');
select is(amux.app_api_b1_withdrawal_ack(:'fence',:'other'),false,'G2 needs every role');
select ok(amux.app_api_request_scoped_removal(:'key_proof',clock_timestamp()),'G2 handoff');
select is(amux.app_api_b1_withdrawal_ack(:'fence',:'other'),false,'G2 unknown');
select throws_ok(format($q$select amux.environment_uninstall('claim',%L)$q$,:'f'),
 '55000','api_withdrawal_required','G1 alone cannot release cleanup');
reset role;
select ok(exists(select from amux.app_secrets where id=:'sid' and revoked_at is not null)
 and exists(select from amux.app_api_environment_identities where reservation_id=:'rid')
 and exists(select from amux.app_api_withdrawal_queue where operation_id=:'off_id' and gateway_environment_id=:'other'),
 'partial ACK retains revoked credentials, identity and retry');

savepoint stale_binding;
update amux.app_environments set binding_revision=binding_revision+1 where id=:'ea';
select is(amux.app_api_b1_withdrawal_ack(:'fence',:'env'),false,'live binding change invalidates readback');
rollback to stale_binding;

select app_api_writer.app_api_scoped_key_withdraw_claim('restart',60) task \gset
select ok(app_api_writer.app_api_scoped_key_withdraw_complete(
 (:'task'::jsonb->>'jobId')::uuid,(:'task'::jsonb->>'lease')::uuid,:'off_id',(:'task'::jsonb->>'requestId')::uuid,
 (:'task'::jsonb->>'reservationId')::uuid,:'task'::jsonb->>'keyId',null,'234'),'writer confirms absence');
set local role service_role;
select is(amux.app_api_b1_withdrawal_ack(:'fence',:'other'),false,'writer receipt alone is insufficient');
select is(amux.app_api_confirm_scoped_withdrawal(:'key_proof',clock_timestamp()),false,'old challenge rejected');
select amux.app_api_scoped_withdrawal_challenges(:'off_id',:'other')->0 removed \gset
select ok(amux.app_api_confirm_scoped_withdrawal(:'removed',clock_timestamp()),'fresh G2 observation');
select ok(amux.app_api_b1_withdrawal_ack(:'fence',:'other'),'G2 complete');
reset role;
savepoint corrupted;
update amux.app_api_scoped_withdrawals set writer_resource_version=null
 where operation_id=:'off_id' and gateway_environment_id=:'other' and role='provider';
select throws_ok(format($q$select amux.environment_uninstall('claim',%L)$q$,:'f'),
 '55000','api_withdrawal_required','removed timestamp without writer resource version cannot release claim');
rollback to corrupted;
update amux.app_api_scoped_withdrawals set secret_id=gen_random_uuid()
 where operation_id=:'off_id' and gateway_environment_id=:'env' and role='caller';
select is(amux.app_api_b1_withdrawal_ack(:'fence',:'env'),false,'reject mismatched caller secret');
rollback to corrupted;
update amux.app_api_scoped_withdrawals set key_id='substituted'
 where operation_id=:'off_id' and gateway_environment_id=:'other' and role='provider';
select is(amux.app_api_b1_withdrawal_ack(:'fence',:'other'),false,'reject mismatched provider job key');
rollback to corrupted;
delete from amux.app_api_scoped_withdrawals where operation_id=:'off_id' and gateway_environment_id=:'other' and role='provider';
select is(amux.app_api_b1_withdrawal_ack(:'fence',:'other'),false,'missing pending provider withdrawal has no identity retirement');
set local role service_role;
select throws_ok(format($q$select amux.environment_uninstall('claim',%L)$q$,:'f'),
 '55000','api_withdrawal_required','direct claim cannot skip a missing provider withdrawal');
reset role;
rollback to corrupted;
delete from amux.app_api_scoped_withdrawals where operation_id=:'off_id' and gateway_environment_id=:'other' and role='caller';
select is(amux.app_api_b1_withdrawal_ack(:'fence',:'other'),false,'missing role cannot turn partial ACK into success');
rollback to corrupted;
select amux.environment_uninstall('claim',:'f')->'lease' lease \gset
select ok(exists(select from amux.app_secrets where id=:'sid'),'both ACKs still await B1 finish');
select amux.environment_uninstall(action,:'lease'::jsonb||jsonb_build_object('step',step))
 from unnest(array['httpTrigger','originDomain','aliases','versions','function']) with ordinality s(step,i)
 cross join unnest(array['start','complete']) with ordinality a(action,j) order by i,j;
select amux.environment_uninstall('finish',:'lease');
select is(amux.app_api_b1_withdrawal_ack(:'fence',:'env'),false,'finished operation cannot be reused');
select ok(not exists(select from amux.app_secrets where id=:'sid')
 and exists(select from amux.app_api_identity_retirements where reservation_id=:'rid' and retired_at is not null),
 'successful finish retires Test caller');
select ok(exists(select from amux.app_api_environment_edges where id=:'peer' and revoked_at is null)
 and exists(select from amux.app_secrets where id=:'psid' and revoked_at is null),'Prod -> Test remains intact');
select generation gen,gen_random_uuid() fresh from amux.app_environments where id=:'ea' \gset
select amux.app_api_issue_environment_caller(:'env',:'a',:'ea',:'gen',gen_random_uuid(),:'fresh','replacement') replacement \gset
select ok(:'replacement'<>:'rid' and :'fresh'<>:'sid'
 and exists(select from amux.app_secrets where id=:'fresh' and ciphertext='replacement')
 and exists(select from amux.app_api_environment_edges where id=:'edge' and revoked_at is not null),
 'new identity and secret do not restore the retired edge');
select is(amux.app_api_confirm_scoped_withdrawal(:'caller',clock_timestamp()),false,'late ACK rejected');
select * from finish();
rollback;
