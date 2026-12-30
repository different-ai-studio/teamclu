begin;
select no_plan();
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
-- The operation was retired and recreated. The previous scoped publication
-- remains a risk at the same endpoint even though the operation ID changed.
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(:'other',:'b',:'eb','secondary.test');
insert into amux.app_api_environment_edges(id,actor_id,team_id,caller_app_id,caller_app_environment_id,
 target_app_id,target_app_environment_id,gateway_environment_id,operation_id,method,path,initial_scope)
 values(gen_random_uuid(),:'actor',:'team',:'a',:'ea',:'b',:'eb',:'other',gen_random_uuid(),'GET',:'path','{}')
 returning id prior \gset
select amux.app_api_revoke_environment_edge(:'actor',:'prior');
insert into amux.app_api_environment_edge_attempts(request_id,edge_id,actor_id,context)
 values(gen_random_uuid(),:'prior',:'actor',jsonb_build_object('gatewayGeneration','1',
 'callerIdentity',jsonb_build_array(gen_random_uuid(),1,1,'waiting_deploy'))) returning request_id old_req \gset
insert into amux.app_api_scoped_observations(request_id,side,snapshot_hash,serving_origin)
 values(:'old_req','gateway',repeat('d',64),jsonb_build_object('gatewayHost',
 (select gateway_host from amux.app_api_scoped_placements where app_environment_id=:'eb' and gateway_environment_id=:'other')));
delete from amux.app_api_scoped_placements where gateway_environment_id=:'other' and app_environment_id=:'eb';
insert into amux.app_api_apig_gateways values(:'env','gw','123','cn-hangzhou','env','api');
select gen_random_uuid() edge \gset
set local role service_role;
select amux.app_api_apig_grant(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'edge',:'env',gen_random_uuid(),repeat('Q',95)||'=');
reset role;
select reservation_id rid from amux.app_api_apig_rules where edge_id=:'edge' \gset
set local role service_role;
select amux.app_api_apig_rotate(:'admin',:'a',:'ea',:'env',gen_random_uuid(),:'rid');
select amux.app_api_apig_exit_next(:'env') rotation \gset
select amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',:'edge',null,null,null,null);
select amux.app_api_apig_next(:'env','revoke',60) job \gset
select (:'job'::jsonb->>'jobId') jid,(:'job'::jsonb->>'lease') lease \gset
savepoint never_attempted;
reset role;
delete from amux.app_api_scoped_observations where request_id=:'old_req';
set local role service_role;
select ok(amux.app_api_apig_current(:'jid',2,:'lease') and not amux.app_api_apig_current(:'jid',2,:'lease',true),
 'lost old ACK permits APIG removal but not completion');
reset role;
delete from amux.app_api_environment_edge_attempts where edge_id=:'prior';
set local role service_role;
select ok(amux.app_api_apig_finish(:'jid',2,:'lease',repeat('b',64),null,null,null,null),
 'no old manifest attempt means there was never an old publication to prove');
rollback to never_attempted;
savepoint early;
select ok(not amux.app_api_apig_finish(:'jid',2,:'lease',repeat('b',64),null,null,null,null),
 'new gateway absence cannot close a withdrawal while the old gateway is unconfirmed');
rollback to early;
reset role;
update amux.app_api_environments set applied_generation=generation where id=:'other' returning generation gen \gset
update amux.app_api_jobs set state='succeeded',publisher_snapshot_hash=repeat('e',64),
 publisher_ack_lease_fingerprint=sha256('lease'),stage_one_publisher_owned=true
 where environment_id=:'other' and generation=:'gen' returning id old_job \gset
insert into amux.app_api_gateway_releases(environment_id,job_id,generation,snapshot_hash,publisher_instance,direct_routes_hash,acknowledged_at)
 values(:'other',:'old_job',:'gen',repeat('e',64),'cloud-api-direct-v1',sha256('[]'),clock_timestamp());
set local role service_role;
select amux.app_api_b1_denial_challenges(:'other',null)->0 challenge \gset
select ok(amux.app_api_b1_confirm_denial(:'challenge','{"revision":"r1","proxyIds":["p1"]}',
 jsonb_build_array(jsonb_build_object('proxyId','p1','nonce',gen_random_uuid(),'status',403,'upstreamHits',0,'challenge',:'challenge'::jsonb))),
 'old worker confirms denial on exact caller and route');
select ok(amux.app_api_apig_current(:'jid',2,:'lease',true),'new lease can confirm after both readbacks');
select ok(amux.app_api_apig_finish(:'jid',2,:'lease',repeat('b',64),null,null,null,null),'both gateways confirmed');
select is(amux.app_api_apig_manage('get',:'admin',:'b',:'eb',:'edge',null,null,null,null)->>'status',
 'revocation_confirmed','withdrawal complete');
reset role;
insert into amux.app_api_apig_exits(operation_id,gateway,kind,app_id,environment_id,actor_id,generation,binding_revision,affected)
 select gen_random_uuid(),:'env','undeploy',app_id,id,:'actor',generation,binding_revision,1 from amux.app_environments where id=:'eb';
select ok(amux.app_api_apig_exit_proof(x) is not null,'valid proof before rollback: '||x.kind)
 from amux.app_api_apig_exits x where pending;
update amux.app_api_environments set generation=generation+1 where id=:'other';
set local role service_role;
select is(amux.app_api_apig_manage('get',:'admin',:'b',:'eb',:'edge',null,null,null,null)->>'status',
 'revoking','rollback invalidates the old receipt without restoring the grant');
select ok(not amux.app_api_apig_exit_current(:'rotation'),'rollback fences outstanding rotation and credential retirement');
select is(amux.app_api_apig_exit_next(:'env'),null::jsonb,'no target exit proof on a stale old generation');
select throws_ok(format('select amux.app_api_apig_grant(%L,%L,%L,%L,%L,%L,''GET'',%L,%L,%L,%L,repeat(''Q'',95)||''='')',
 :'actor',:'a',:'ea',:'b',:'eb',:'op',:'path',gen_random_uuid(),:'env',gen_random_uuid()),
 'PT409','apig_withdrawal_pending','stale old evidence blocks regrant after rollback');
reset role;
select ok(not exists(select from amux.app_api_environment_edges where revoked_at is null),'rollback leaves no active grant');
select * from finish();
rollback;
