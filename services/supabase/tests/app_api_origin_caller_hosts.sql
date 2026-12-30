begin;
select no_plan();
\i fixtures/app_api_origin_inventory.psql
select pg_temp.accept_origin(:'b',:'eb',:'env');
select gen_random_uuid() req,gen_random_uuid() req2,gen_random_uuid() sid,
 jsonb_build_object('callerAppId',:'a','callerAppEnvironmentId',:'ea','operationId',:'op','method','GET','path',:'path') input \gset
set local role service_role;
select amux.app_api_origin_secret(:'b',:'bt',:'admin','ensure',
 jsonb_build_object('id',gen_random_uuid(),'ciphertext',repeat('T',95)||'='),null) test_key \gset
reset role;
select pg_temp.accept_origin(:'b',:'bt',:'env');
set local role service_role;
select amux.app_api_apig_manage('grant',:'admin',:'b',:'eb',:'req',:'env',:'input',:'sid',repeat('Q',95)||'=');
savepoint one_target;
select amux.app_api_apig_manage('grant',:'admin',:'b',:'bt',:'req2',:'env',:'input',gen_random_uuid(),repeat('R',95)||'=');
reset role;
savepoint drift;
update amux.app_api_scoped_origins set trigger_id='wrong' where app_environment_id=:'eb';
select throws_ok(format('select pg_temp.b1_joint_deploy(%L,''prod'')',:'req'),'55000','b1_binding_changed',
 'an unverified trigger blocks caller admission');
rollback to drift;
savepoint deploy_rpc;
select pg_temp.b1_joint_deploy(:'req','prod',true);
select amux.operation_fence(o) fence,o.request_hash hash,d.release_id release
 from amux.app_environment_operations o join amux.app_environment_deployments d on d.id=o.attempt_id
 where o.environment_id=:'ea' and o.finished_at is null \gset
set local role service_role;
select is(amux.app_api_b1_deployment(:'admin',:'fence',:'hash',:'release',null)#>>'{callers,0,mode}',
 'apig-dns','worker must explicitly support pinned hosts');
rollback to deploy_rpc;
select pg_temp.b1_joint_deploy(:'req','prod');
select operation_id oid,identity_digest digest from amux.app_api_b1_receipts where environment_id=:'ea' \gset
select is(amux.app_api_b1_material(:'oid')#>'{callers,0,originHosts}',
 jsonb_build_object(:'eb','prod.cn-hangzhou-vpc.fcapp.run',:'bt','test.cn-hangzhou-vpc.fcapp.run'),
 'one caller pins both private hosts by target environment');
select ok((select bool_and(amux.app_api_apig_delivery(e) is not null) from amux.app_api_environment_edges e
 where id in (:'req',:'req2')), 'both destinations eligible');
select is(amux.app_api_b1_material(operation_id),amux.app_api_b1_base_material(operation_id),
 'provider only material stays byte compatible') from amux.app_api_b1_receipts where environment_id=:'eb';
savepoint changed;
update amux.app_api_deploy_scopes set origin_host='different.cn-hangzhou-vpc.fcapp.run' where edge_id=:'req';
select isnt(amux.app_api_b1_material(:'oid')->>'identityDigest',:'digest','host is authenticated by receipt');
select is(amux.app_api_b1_serving(:'a',:'ea',:'env'),null::jsonb,'old receipt rejects altered snapshot');
-- Simulate an authentic caller receipt for a prior host.
update amux.app_api_b1_receipts set identity_digest=amux.app_api_b1_material(:'oid')->>'identityDigest' where operation_id=:'oid';
select is((select amux.app_api_apig_delivery(e) from amux.app_api_environment_edges e where id=:'req'),
 null::jsonb,'same target ID with different trigger host cannot publish');
select ok((select amux.app_api_apig_delivery(e) is not null from amux.app_api_environment_edges e where id=:'req2'),
 'other destination remains eligible');
update amux.app_api_deploy_scopes set origin_host=null where operation_id=:'oid';
update amux.app_api_b1_receipts set identity_digest=amux.app_api_b1_base_material(:'oid')->>'identityDigest' where operation_id=:'oid';
select ok(amux.app_api_b1_serving(:'a',:'ea',:'env') is not null,'pre-upgrade receipt still readable');
select is((select amux.app_api_apig_delivery(e) from amux.app_api_environment_edges e where id=:'req'),
 null::jsonb,'pre-upgrade receipt cannot attest DNS delivery');
rollback to changed;
set local role service_role;
select amux.app_api_origin_secret(:'b',:'bt',:'admin','reset',
 jsonb_build_object('id',:'test_key'::jsonb->>'id','ciphertext',repeat('R',95)||'='),1);
reset role;
savepoint pending;
select lives_ok(format('select pg_temp.b1_joint_deploy(%L,''prod'')',:'req'),'peer can deploy during provider reset');
select is((select amux.app_api_apig_delivery(e) from amux.app_api_environment_edges e where id=:'req2'),
 null::jsonb,'pending key never passes delivery');
rollback to pending;
set local role service_role;
select amux.app_api_apig_manage('revoke',:'admin',:'b',:'bt',:'req2',null,null,null,null);
reset role;
select is(amux.app_api_b1_material(:'oid')->>'identityDigest',:'digest','reset and revocation do not rewrite caller history');
select ok((select amux.app_api_apig_delivery(e) is not null from amux.app_api_environment_edges e where id=:'req'),
 'sibling remains eligible after reset and revocation');
rollback to one_target;

-- Establish the reverse DNS grant, then rotate both outgoing credentials
-- and reset both providers before either worker starts its deployment.
select amux.app_api_origin_catalog(:'admin','draft',:'team',:'a',
 pg_temp.draft(0,'reverse')||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'ea',
 jsonb_build_object('id',gen_random_uuid(),'ciphertext',repeat('A',95)||'=')) doc \gset
reset role;
select pg_temp.b1_joint_deploy(:'req','prod');
set local role service_role;
select amux.app_api_origin_next(:'env',30) job \gset
select ok(amux.app_api_origin_finish(:'ea',(:'job'::jsonb->>'lease')::uuid,'passed',null),'reverse provider accepted');
select amux.app_api_origin_catalog(:'admin','publish',:'team',:'a',
 pg_temp.publish(:'doc')||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'ea',null);
reset role;
select id reverse_op,gen_random_uuid() reverse_req from amux.app_api_operations where app_id=:'a' and path=:'path' \gset
set local role service_role;
select amux.app_api_apig_manage('grant',:'admin',:'a',:'ea',:'reverse_req',:'env',
 jsonb_build_object('callerAppId',:'b','callerAppEnvironmentId',:'eb','operationId',:'reverse_op','method','GET','path',:'path'),
 gen_random_uuid(),repeat('W',95)||'=');
reset role;
select pg_temp.b1_joint_deploy(:'reverse_req','prod');
create function pg_temp.rotate_both(app uuid,env uuid,gateway uuid,replacement text) returns boolean language plpgsql as $$
declare admin_id constant uuid:='00000000-0000-0010-0000-000000000201'; rid uuid; k jsonb;
begin
 k:=amux.app_api_origin_secret(app,env,null,'read',null,null);
 perform amux.app_api_origin_secret(app,env,admin_id,'reset',
   jsonb_build_object('id',k->>'id','ciphertext',repeat('V',95)||'='),1);
 rid:=(amux.app_api_apig_key_status(admin_id,app,env,gateway)->>'reservationId')::uuid;
 perform amux.app_api_apig_rotate(admin_id,app,env,gateway,gen_random_uuid(),rid);
 return amux.app_api_apig_exit_finish(amux.app_api_apig_exit_next(gateway),gen_random_uuid(),repeat(replacement,95)||'=');
end $$;
set local role service_role;
select ok(pg_temp.rotate_both(:'a',:'ea',:'env','J'),'A rotated');
select ok(pg_temp.rotate_both(:'b',:'eb',:'env','K'),'B rotated');
reset role;
select lives_ok(format('select pg_temp.b1_joint_deploy(%L,''prod'')',:'req'),'A deploys before B refreshes caller material');
select lives_ok(format('select pg_temp.b1_joint_deploy(%L,''prod'')',:'reverse_req'),'B can also redeploy');
select * from finish();
rollback;
