begin;
select no_plan();
\i fixtures/app_api_b1_entrypoints.psql
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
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
savepoint recover;
select amux.app_api_apig_rotate(:'admin',:'a',:'ea',:'env',:'req',:'rid');
select amux.app_api_apig_exit_next(:'env') proof \gset
select isnt(:'proof'::jsonb->>'operationId',:'req','public request cannot alias issuance');
rollback to recover;
select is(amux.app_api_apig_rotate(:'admin',:'a',:'ea',:'env',:'rot',:'rid')->>'status','disabling','record explicit request');
select amux.app_api_apig_exit_next(:'env') proof \gset
select ok(not amux.app_api_apig_exit_current(:'proof'::jsonb||'{"generation":"77"}'),'reject stale generation');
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
