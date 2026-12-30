begin;
select no_plan();
\i fixtures/app_api_b1_entrypoints.psql
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
\i fixtures/app_api_b1_joint.psql
insert into amux.app_api_apig_gateways values(:'env','gw-private','123','cn-hangzhou','env','api');
select gen_random_uuid() req,gen_random_uuid() sid, gen_random_uuid() rot,gen_random_uuid() fresh \gset
select amux.app_api_apig_grant(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'req',:'env',:'sid',repeat('Q',95)||'=');
select amux.app_api_apig_grant(:'actor',:'a',:'ap',:'b',:'bt',:'op','GET',:'path',gen_random_uuid(),:'env',gen_random_uuid(),repeat('R',95)||'=');
select reservation_id rid from amux.app_api_apig_rules where edge_id=:'req' \gset
select format('select amux.app_api_apig_rotate(%L,%L,%L,%L,%L,%L)',:'admin',:'a',:'ea',:'env',:'rot',:'rid') rotate_sql \gset
update amux.app_api_apig_consumers set consumer_id='original' where caller_environment_id=:'ea';
set local role service_role;
select throws_ok(replace(:'rotate_sql',:'admin',:'writer'),'PT403',null,'only caller admin rotates');
select throws_ok(replace(:'rotate_sql',:'rid',gen_random_uuid()::text),'PT409',null,'stale reservation denied');
select is(amux.app_api_apig_key_status(:'admin',:'a',:'ea',:'env')->>'reservationId',:'rid','status pins the caller identity');
savepoint deployer_lost;
reset role;
select pg_temp.b1_joint_deploy(:'req','prod');
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'a',:'bob','admin');
select is(amux.effective_environment_role(:'bob',:'a',:'ea'),'admin','replacement is an environment administrator');
set local role service_role;
select amux.app_api_apig_rotate(:'admin',:'a',:'ea',:'env',:'rot',:'rid');
reset role;
update amux.members set status='disabled' where id=:'actor';
set local role service_role;
select lives_ok(replace(replace(:'rotate_sql',:'admin',:'writer'),:'rot',gen_random_uuid()::text),
 'new admin can recover when the original deployer has left the team');
rollback to deployer_lost;
savepoint dual_role;
\if :{?pre_origin}
select ok(to_regprocedure('amux.app_api_origin_secret(uuid,uuid,uuid,text,jsonb,bigint)') is null,
 'pre-origin rehearsal stops at the historical APIG schema');
\else
select amux.app_api_origin_secret(:'a',:'ea',:'admin','ensure',
 jsonb_build_object('id',gen_random_uuid(),'ciphertext',repeat('A',95)||'='),null) origin_key \gset
\endif
select amux.app_api_apig_rotate(:'admin',:'a',:'ea',:'env',:'rot',:'rid');
select amux.app_api_apig_exit_next(:'env') dual_proof \gset
select amux.app_api_revoke_environment_edge(:'actor',:'req');
select ok(amux.app_api_apig_exit_finish(:'dual_proof',:'fresh',repeat('X',95)||'='),'retire final caller identity');
select ok(not amux.app_api_apig_exit_finish(:'dual_proof',:'fresh',repeat('X',95)||'='),'stale retirement cannot reissue');
\if :{?origin_key}
select ok(amux.app_api_origin_secret(:'a',:'ea',null,'read',null,null)=:'origin_key'::jsonb,
 'retiring a caller does not delete or change its own provider secret');
\endif
reset role;
select ok(not exists(select from amux.app_secrets where id in (:'fresh',:'sid')),'only caller key retired');
rollback to dual_role;
savepoint recover;
select amux.app_api_apig_rotate(:'admin',:'a',:'ea',:'env',:'req',:'rid');
select amux.app_api_apig_exit_next(:'env') proof \gset
select isnt(:'proof'::jsonb->>'operationId',:'req','public request cannot alias issuance');
rollback to recover;
select is(amux.app_api_apig_rotate(:'admin',:'a',:'ea',:'env',:'rot',:'rid')->>'status','disabling','record explicit request');
select amux.app_api_apig_exit_next(:'env') proof \gset
select ok(not amux.app_api_apig_exit_current(:'proof'::jsonb||'{"generation":"77"}'),'reject stale generation');
select gen_random_uuid() retry_id \gset
select replace(:'rotate_sql',:'rot',:'retry_id') retry_sql \gset
select throws_ok(:'retry_sql','PT409',null,'live pending request cannot be superseded');
-- Seed an earlier decision by an actor whose membership/role was lost
-- without advancing this environment's binding revision.
savepoint owner_lost;
reset role;
update amux.app_api_apig_exits set actor_id=:'bob' where request_id=:'rot';
set local role service_role;
select ok(not amux.app_api_apig_exit_current(:'proof'),'former admin cannot complete the old operation');
select lives_ok(:'retry_sql','current admin can take over from a demoted actor at unchanged revision');
rollback to owner_lost;
reset role;
update amux.app_api_apig_exits set actor_id=gen_random_uuid() where request_id=:'rot';
set local role service_role;
select ok(not amux.app_api_apig_exit_current(:'proof'),'missing actor is no longer authorized');
select lives_ok(:'retry_sql','current admin can take over from a missing actor at unchanged revision');
select ok(not amux.app_api_apig_exit_current(:'proof'),'takeover fences stale ACK at the same revision');
select amux.app_api_apig_exit_next(:'env') takeover \gset
select ok(amux.app_api_apig_exit_finish(:'takeover',:'fresh',repeat('X',95)||'='),'new administrator can finish after readback');
rollback to owner_lost;
savepoint changed;
reset role;
update amux.app_environments set frozen=true where id=:'ea';
set local role service_role;
select ok(not amux.app_api_apig_exit_current(:'proof'),'no delayed approval after freeze');
rollback to changed;
reset role;
update amux.app_environments set binding_revision=binding_revision+1 where id=:'ea';
set local role service_role;
select ok(not amux.app_api_apig_exit_finish(:'proof',:'fresh',repeat('X',95)||'='),'no replacement after binding change');
select throws_ok(replace(:'retry_sql',:'admin',:'writer'),'PT403',null,'only current admin may renew approval');
savepoint changed_consumer;
reset role;
update amux.app_api_apig_consumers set consumer_id='different' where caller_environment_id=:'ea';
set local role service_role;
select throws_ok(:'retry_sql','PT409',null,'cannot retarget stale approval to another consumer');
rollback to changed_consumer;
savepoint revoked_before_retry;
select amux.app_api_revoke_environment_edge(:'actor',:'req');
select lives_ok(:'retry_sql','retirement recovery still possible after last grant is revoked');
select amux.app_api_apig_exit_next(:'env') retired \gset
select ok(amux.app_api_apig_exit_finish(:'retired',:'fresh',repeat('X',95)||'='),'disable readback retires without reissue');
reset role;
select ok(not exists(select from amux.app_secrets where id in (:'fresh',:'sid')),'no grant means no replacement');
rollback to revoked_before_retry;
select lives_ok(:'retry_sql','new request recovers a permanently stale binding revision');
select throws_ok(:'rotate_sql','PT409',null,'superseded request cannot create or authorize a new operation');
select ok(not amux.app_api_apig_exit_finish(:'proof',:'fresh',repeat('X',95)||'='),'old ACK remains invalid');
select coalesce(amux.app_api_apig_exit_next(:'env'),'{}') renewed \gset
select ok((:'renewed'::jsonb->>'operationId')<> (:'proof'::jsonb->>'operationId')
 and (:'renewed'::jsonb->>'bindingRevision')::bigint=(:'proof'::jsonb->>'bindingRevision')::bigint+1
 and (:'renewed'::jsonb-'operationId'-'bindingRevision')=(:'proof'::jsonb-'operationId'-'bindingRevision'),
 'new proof pins the original identity and consumer at the current revision');
select ok(not amux.app_api_apig_exit_finish(:'proof'::jsonb||jsonb_build_object('bindingRevision',
 :'renewed'::jsonb->>'bindingRevision'),:'fresh',repeat('X',95)||'='),'old operation cannot patch the revision');
reset role;
select ok(exists(select from amux.app_secrets where id=:'sid') and not exists(select from amux.app_secrets where id=:'fresh'),
 'no issuance until a new disable readback');
set local role service_role;
select ok(amux.app_api_apig_exit_finish(:'renewed',:'fresh',repeat('X',95)||'='),'new disable readback completes replacement');
select is(amux.app_api_apig_rotate(:'admin',:'a',:'ea',:'env',:'retry_id',:'rid')->>'status','pending_deployment',
 'retry after replacement is idempotent');
reset role;
select ok(not exists(select from amux.app_secrets where id=:'sid') and exists(select from amux.app_secrets where id=:'fresh'),
 'recovery replaces the original credential exactly once');
select ok(not exists(select from amux.app_api_apig_exits where environment_id=:'ea' and pending)
 and exists(select from amux.app_api_apig_exits where request_id=:'rot' and acknowledged_at is null
    and superseded_by=(:'renewed'::jsonb->>'operationId')::uuid),'superseded approval is auditable and no longer blocks deployment');
rollback to changed;
select ok(amux.app_api_apig_exit_finish(:'proof',:'fresh',repeat('X',95)||'='),'replacement requires exact disable proof');
select ok(not amux.app_api_apig_exit_finish(:'proof',gen_random_uuid(),repeat('M',95)||'='),'ACK cannot mint twice');
select is(amux.app_api_apig_rotate(:'admin',:'a',:'ea',:'env',:'rot',:'rid')->>'status','pending_deployment','lost response retry');
select is(amux.app_api_apig_next(:'env','worker',60),null::jsonb,'no publication before confirmed deploy');
reset role;
select ok(exists(select from amux.app_api_environment_identities where secret_id=:'fresh' and reservation_id<>:'rid')
 and not exists(select from amux.app_secrets where id=:'sid'),'new identity replaces retired secret');
rollback to recover;
select amux.app_api_apig_rotate(:'admin',:'a',:'ea',:'env',:'rot',:'rid');
select amux.app_api_apig_exit_next(:'env') proof \gset
select amux.app_api_revoke_environment_edge(:'actor',:'req');
select ok(amux.app_api_apig_exit_finish(:'proof',:'fresh',repeat('X',95)||'='),'finish after concurrent revoke');
reset role;
update amux.app_api_apig_consumers set consumer_id='next' where caller_environment_id=:'ea';
select is(amux.app_api_apig_next(:'env','worker',30)->>'consumerId','original','withdraw using original consumer');
select ok(exists(select from amux.app_api_environment_edges where id=:'req' and revoked_at is not null)
 and not exists(select from amux.app_secrets where id=:'fresh'),'last revoked edge never causes reissue');
rollback to recover;
reset role;
insert into amux.app_environment_deployments(environment_id,status,verified_at)
 values(:'ea','succeeded',now()) returning id dep \gset
update amux.app_environments set current_deployment_id=:'dep' where id=:'ea';
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,external_id)
 values(:'ea','function','123','cn-hangzhou','function:fixture','fixture'),
       (:'ea','trigger','123','cn-hangzhou','trigger:fixture','http-fixture');
select jsonb_build_object('kind','undeploy','idempotencyKey','off',
 'expectedRevision',amux.environment_operation(:'admin',:'a',:'ea','read','{}')->>'revision') request \gset
select amux.environment_operation(:'admin',:'a',:'ea','begin',:'request') f \gset
select :'f'::jsonb->>'operationId' off_id \gset
select ok(not exists(select from amux.app_api_jobs where environment_id=:'env'),'no Kong withdrawal');
select is(amux.app_api_apig_exit_next(:'env'),null::jsonb,'wait for individual rule readback');
select amux.app_api_apig_next(:'env','worker',30) job \gset
select ok(amux.app_api_apig_finish((:'job'::jsonb->>'jobId')::uuid,2,(:'job'::jsonb->>'lease')::uuid,
 repeat('b',64),null,null,null,null),'rule removed');
select amux.app_api_apig_exit_next(:'env') proof \gset
select ok(not amux.app_api_apig_exit_finish(:'proof'::jsonb||'{"bindingRevision":"-1"}',null,null),'stale exit rejected');
select ok(amux.app_api_apig_exit_finish(:'proof',null,null),'confirm consumer disabled');
select ok(exists(select from amux.app_secrets where id=:'sid'),'keep secret until finish');
select amux.environment_uninstall('claim',:'f')->'lease' lease \gset
select ok(exists(select from amux.app_secrets where id=:'sid'),'both ACKs still await B1 finish');
select amux.environment_uninstall(action,:'lease'::jsonb||jsonb_build_object('step',step))
 from unnest(array['httpTrigger','originDomain','aliases','versions','function']) with ordinality s(step,i)
 cross join unnest(array['start','complete']) with ordinality a(action,j) order by i,j;
select amux.environment_uninstall('finish',:'lease');
select ok(not exists(select from amux.app_secrets where id=:'sid'),'retire on successful finish');
select ok(exists(select from amux.app_api_environment_edges where caller_app_environment_id=:'ap' and revoked_at is null),'sibling continuous');
select * from finish();
rollback;
