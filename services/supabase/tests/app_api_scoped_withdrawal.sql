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
select is(pg_temp.cutover(true,pg_temp.secret_check_id()),'enabled','enable scoped credentials');
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset
insert into amux.app_api_environments(name) values('secondary') returning id gw2 \gset
insert into amux.app_api_gateway_candidates values(:'a',:'ea',:'env'),(:'a',:'et',:'env'),(:'a',:'et',:'gw2');

insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 select gateway_environment_id,app_id,app_environment_id,'gateway.test' from amux.app_api_gateway_candidates;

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
update amux.app_api_scoped_key_jobs set lease_until=now() where id=(:'claim'::jsonb->>'jobId')::uuid;
savepoint initial_job;
select amux.app_api_reserve_scoped_key(:'env',:'team',:'a',:'ea',gen_random_uuid(),1,generation,binding_revision)
 from amux.app_environments where id=:'ea';
select throws_ok(format('insert into amux.app_lifecycle_operations(app_id,kind) values(%L,''delete'')',:'a'),
 '55000','api_withdrawal_required','A1 deletion cannot strand an orphan');
rollback to initial_job;
select throws_ok(format($q$insert into amux.app_recycle_batches(app_id,deleted_by,deleted_at,purge_after,state,prior)
 values(%L,%L,now(),now()+interval '720 hours','recycled','{}')$q$,:'a','00000000-0000-0010-0000-000000000401'),
 'PT409','api_withdrawal_required','recycle cannot strand an orphan');
select generation gen from amux.app_environments where id=:'et' \gset
select amux.app_api_issue_environment_caller(:'env',:'a',:'et',:'gen',gen_random_uuid(),gen_random_uuid(),'fixture') caller \gset
savepoint mixed;
select amux.app_api_stage_environment_identity(:'env',:'a',:'et','provider',null,'stage',repeat('x',43));
select jsonb_build_object('kind','undeploy','idempotencyKey','mixed',
 'expectedRevision',amux.environment_operation(:'admin',:'a',:'et','read','{}')->>'revision') mixed_request \gset
select throws_ok(format($q$select amux.environment_operation(%L,%L,%L,'begin',%L)$q$,:'admin',:'a',:'et',:'mixed_request'),
 '55000','scoped_provider_job_required','reject mixed staged provider before blocking the shared queue');
select is((amux.app_api_environment_identity(:'env',:'a',:'et','caller')).reservation_id,:'caller'::uuid,
 'rejected uninstall rolls back caller suspension');
rollback to mixed;
savepoint scoped_edges;
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(:'env',:'b',:'eb','gateway.test');
insert into amux.app_api_environment_edges(id,actor_id,team_id,caller_app_id,caller_app_environment_id,
 target_app_id,target_app_environment_id,gateway_environment_id,operation_id,method,path,initial_scope)
 select gen_random_uuid(),gen_random_uuid(),:'team',:'a',id,:'b',:'eb',:'env',gen_random_uuid(),'GET','/items','{}'
 from amux.app_environments where id in (:'ea',:'et');
update amux.app_environments set protected=true where id=:'eb';
select jsonb_build_object('kind','undeploy','idempotencyKey','with-edge',
 'expectedRevision',amux.environment_operation(:'admin',:'a',:'et','read','{}')->>'revision') edge_request \gset
select amux.environment_operation(:'admin',:'a',:'et','begin',:'edge_request') edge_fence \gset
select is((select caller_app_environment_id from amux.app_api_environment_edges where revoked_at is null),
 :'ea'::uuid,'sibling grant stays active on the same gateway');
select is((select count(*) from amux.app_api_environment_edge_audit where action='revoke'),0::bigint,
 'caller undeploy never impersonates a target admin even when target is protected');
select is((select request_id from amux.app_api_environment_edge_audit where action='undeploy'),
 (:'edge_fence'::jsonb->>'operationId')::uuid,'retiring grant is revoked with uninstall audit');
rollback to scoped_edges;
select jsonb_build_object('kind','undeploy','idempotencyKey','off',
 'expectedRevision',amux.environment_operation(:'admin',:'a',:'et','read','{}')->>'revision') request \gset
select amux.environment_operation(:'admin',:'a',:'et','begin',:'request') f \gset
select :'f'::jsonb->>'operationId' op \gset
select is(amux.app_api_confirm_withdrawal(amux.app_api_withdrawal_challenges(:'op')->0),false,
 'old challenge echo cannot bypass scoped removal');
\i fixtures/app_api_scoped_withdrawal.sql
select ok(not has_function_privilege('authenticated',rpc,'execute') and not has_function_privilege('anon',rpc,'execute')
 and has_function_privilege('service_role',rpc,'execute'),'service only '||rpc)
 from unnest(array['amux.app_api_pending_withdrawals(uuid,integer)','amux.app_api_withdrawal_metrics(uuid)',
 'amux.app_api_scoped_withdrawal_challenges(uuid,uuid)','amux.app_api_confirm_scoped_withdrawal(jsonb,timestamptz)',
 'amux.app_api_request_scoped_removal(jsonb,timestamptz)']) rpc;
select ok(not has_function_privilege('service_role','amux.app_api_confirm_staged_withdrawal(jsonb)','execute')
 and not has_table_privilege('service_role','amux.app_api_scoped_withdrawals','insert,update,delete,select'),
 'no direct service bypass');
savepoint fair;
insert into amux.app_api_withdrawal_queue(gateway_environment_id,operation_id,due_at)
 values(:'env',gen_random_uuid(),clock_timestamp()) returning operation_id newer \gset
select is((select * from amux.app_api_pending_withdrawals(:'env',1)),:'op'::uuid,'oldest gets first poll');
select is((select * from amux.app_api_pending_withdrawals(:'env',1)),:'newer'::uuid,'failure does not monopolize poll');
rollback to fair;
set local role service_role;
select throws_ok(format('select amux.app_api_pending_withdrawals(%L,%s)',:'env',n),'22023',null,'invalid limit '||n)
 from unnest(array[0,101]) n;
select is((select * from amux.app_api_pending_withdrawals(:'env',1)),:'op'::uuid,'discover without B1 list');
select is_empty(format('select amux.app_api_pending_withdrawals(%L,1)',:'env'),'first poll reserves retry delay');
select is((select * from amux.app_api_pending_withdrawals(:'gw2',100)),:'op'::uuid,'independent gateway poll');
select is(amux.app_api_withdrawal_metrics(:'gw2')->>'pendingCount','1','expired writer retained');
select amux.app_api_scoped_withdrawal_challenges(null,:'env')->0 pending \gset
select is(:'pending'::jsonb->>'reservationId',:'caller','cleanup inventory includes caller without active edges');
select is(amux.app_api_confirm_scoped_withdrawal(:'pending',clock_timestamp()),false,'no publication yet');
reset role;
update amux.app_api_withdrawal_queue set due_at=now() where gateway_environment_id=:'env';
select is((select * from amux.app_api_pending_withdrawals(:'env',1)),:'op'::uuid,'lost poll response recovers');
savepoint paused;
-- Paused admission uses direct_finish and must preserve unrelated intents.
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(:'env',:'b',:'eb','gateway.test');
insert into amux.app_api_environment_edges(id,actor_id,team_id,caller_app_id,caller_app_environment_id,
 target_app_id,target_app_environment_id,gateway_environment_id,operation_id,method,path,initial_scope)
 values(gen_random_uuid(),gen_random_uuid(),:'team',:'a',:'ea',:'b',:'eb',:'env',gen_random_uuid(),'GET','/items','{}');
select id jid,generation g,lease_token lease from amux.app_api_stage_one_publisher_direct_claim(:'env',60) \gset
select ok(amux.app_api_stage_one_publisher_snapshot(:'env',:'jid',:'g',:'lease') is not null,'paused snapshot');
select ok(amux.app_api_stage_one_publisher_prepare(:'env',:'jid',:'g',:'lease',repeat('c',64)),'paused prepare');
select ok(amux.app_api_stage_one_publisher_direct_finish(:'env',:'jid',:'g',:'lease',true,repeat('c',64),null,'[]'),
 'paused admission can finish a withdrawal');
select amux.app_api_scoped_withdrawal_challenges(:'op',:'env')->0 paused_proof \gset
select ok(amux.app_api_confirm_scoped_withdrawal(:'paused_proof',clock_timestamp()),'paused release allows ACK');
rollback to paused;
select ok(pg_temp.publish_withdrawal(:'env'),'direct lease protects caller cleanup');
select ok(pg_temp.publish_withdrawal(:'gw2'),'unregistered writer also requires scoped publication');
select amux.app_api_scoped_withdrawal_challenges(:'op',:'env')->0 caller_proof,
 amux.app_api_scoped_withdrawal_challenges(:'op',:'gw2')->0 provider_proof \gset
select is(:'provider_proof'::jsonb->>'kind','pendingKey','orphan not confused with enrolled provider');
select is(:'provider_proof'::jsonb->>'keyId',:'job'::jsonb->>'keyId','removal references exact key');
select is(amux.app_api_confirm_scoped_withdrawal(:'caller_proof',clock_timestamp()-interval '61 seconds'),false,'expired');
select is(amux.app_api_confirm_scoped_withdrawal(:'caller_proof',clock_timestamp()+interval '1 minute'),false,'future');
select is(amux.app_api_confirm_scoped_withdrawal(:'caller_proof'::jsonb-field,clock_timestamp()),false,'missing '||field)
 from unnest(array['requestId','reservationId','operationId','generation','bindingRevision','secretId',
 'gatewayEnvironmentId','gatewayGeneration','snapshotHash']) field;
savepoint superseded;
update amux.app_api_environments set generation=generation+1 where id=:'env';
select is(amux.app_api_confirm_scoped_withdrawal(:'caller_proof',clock_timestamp()),false,'superseded gateway');
rollback to superseded;
savepoint changed;
update amux.app_environments set binding_revision=binding_revision+1 where id=:'et';
select is(amux.app_api_request_scoped_removal(:'provider_proof',clock_timestamp()),false,'stale binding');
rollback to changed;
select ok(amux.app_api_confirm_scoped_withdrawal(:'caller_proof',clock_timestamp()),'first gateway confirmed');
select is(amux.app_api_scoped_withdrawal_challenges(:'op',:'env'),'[]'::jsonb,'lost ACK is visible on re-read');
select is(amux.app_api_confirm_scoped_withdrawal(:'provider_proof',clock_timestamp()),false,'expired lease does not prove removal');
select ok(amux.app_api_request_scoped_removal(:'provider_proof',clock_timestamp()),'explicit writer reconciliation');
savepoint stale_request;
update amux.app_api_scoped_withdrawals set removal_requested_at=clock_timestamp()-interval '61 seconds'
 where operation_id=:'op' and gateway_environment_id=:'gw2';
select amux.app_api_scoped_withdrawal_challenges(:'op',:'gw2')->0 retry_proof \gset
select is(:'retry_proof'::jsonb->>'removalRequestedAt',null,'expired handoff requires a new observation');
select ok(amux.app_api_request_scoped_removal(:'retry_proof',clock_timestamp()),'retry after fresh observation');
select ok((select removal_requested_at>clock_timestamp()-interval '60 seconds'
 from amux.app_api_scoped_withdrawals where operation_id=:'op' and gateway_environment_id=:'gw2'),
 'request freshness is restored');
rollback to stale_request;
savepoint republished;
select amux.app_api_queue_scoped_gateway(:'gw2',:'team',:'a');
select ok(pg_temp.publish_withdrawal(:'gw2'),'next publication');
select is(amux.app_api_scoped_withdrawal_challenges(:'op',:'gw2')->0->>'removalRequestedAt',null,
 'writer must receive a fresh handoff after re-publication');
rollback to republished;
select is(amux.environment_uninstall('list',jsonb_build_object('apps',jsonb_build_array(:'a'))),'[]'::jsonb,
 'pending key prevents B1 discovery');
select throws_ok(format($q$select amux.environment_uninstall('claim',%L)$q$,:'f'),
 '55000','api_withdrawal_required','pending key prevents direct claim after all registered identities ACK');
-- Stand in for the separately authenticated writer, covered by its own suite.
update amux.app_api_scoped_withdrawals set removed_at=clock_timestamp() where job_id=(:'job'::jsonb->>'jobId')::uuid;
select is(amux.app_api_confirm_scoped_withdrawal(:'provider_proof',clock_timestamp()),false,'stale pre-removal challenge');
select amux.app_api_scoped_withdrawal_challenges(:'op',:'gw2')->0 removed \gset
select ok(amux.app_api_confirm_scoped_withdrawal(:'removed',clock_timestamp()),'fresh post-removal ACK');
select is(amux.app_api_withdrawal_metrics(:'gw2')->>'pendingCount','0','writer receipt consumed');
select ok(amux.environment_uninstall('claim',:'f')->'lease' is not null,'only last ACK releases cleanup');
select * from finish();
rollback;
