begin;
select no_plan();
\i fixtures/app_api_origin_inventory.psql
select pg_temp.accept_origin(:'b',:'eb',:'env');
select gen_random_uuid() req2,gen_random_uuid() req,gen_random_uuid() sid,
 jsonb_build_object('callerAppId',:'a','callerAppEnvironmentId',:'ea','operationId',:'op','method','GET','path',:'path') input \gset
set local role service_role;
-- This app is both a provider and a caller. Its own origin reset must not
-- invalidate its outgoing credential. The peer's reset must not unpin FC.
select amux.app_api_origin_secret(:'a',:'ea',:'admin','ensure',
 jsonb_build_object('id',gen_random_uuid(),'ciphertext',repeat('A',95)||'='),null) ca \gset
select amux.app_api_apig_manage('grant',:'admin',:'b',:'eb',:'req',:'env',:'input',:'sid',repeat('Q',95)||'=');
select amux.app_api_apig_manage('grant',:'admin',:'b',:'eb',:'req2',:'env',
 jsonb_set(:'input'::jsonb,'{callerAppEnvironmentId}',to_jsonb(:'ap'::text)),gen_random_uuid(),repeat('T',95)||'=');
reset role;
select pg_temp.b1_joint_deploy(:'req','prod');
select pg_temp.b1_joint_deploy(:'req2','prod');
select current_deployment_id ta,binding_revision tr,api_serving_epoch te from amux.app_environments where id=:'eb' \gset
set local role service_role;
select ok(not amux.app_api_apig_verified(:'env',:'eb',:'ta','4',:'te',:'tr'),'no FC3 verification for DNS');
select is(amux.app_api_apig_next(:'env','old',30),null::jsonb,'legacy client cannot lease DNS job');
select amux.app_api_apig_origin_next(:'env','worker',30) job \gset
select (:'job'::jsonb->>'jobId')::uuid jid,(:'job'::jsonb->>'lease')::uuid token \gset
select is(amux.app_api_apig_origin_next(:'env','sibling',30),null::jsonb,'two grants cannot write the same route concurrently');
savepoint revoked_writer;
select amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',(:'job'::jsonb->>'edgeId')::uuid,null,null,null,null);
select amux.app_api_apig_origin_next(:'env','withdrawal',30) withdrawal \gset
select ok(amux.app_api_apig_finish((:'withdrawal'::jsonb->>'jobId')::uuid,2,(:'withdrawal'::jsonb->>'lease')::uuid,
 repeat('a',64),null,null,null,null),'an interrupted grant does not obstruct withdrawal');
select ok(amux.app_api_apig_origin_next(:'env','sibling',30) is null,'late writes remain fenced after a withdrawal ACK');
reset role;
update amux.app_api_apig_jobs set recheck_after=clock_timestamp()-interval '1 second' where id=:'jid';
set local role service_role;
select amux.app_api_apig_origin_next(:'env','repair',30) repair \gset
select is(:'repair'::jsonb->>'withdrawal','true','after barrier old write is rechecked before the sibling grant');
rollback to revoked_writer;
select is(amux.app_api_apig_material(:'jid',1,:'token')#>>'{backend,sourceType}','DNS','private DNS target');
select is(amux.app_api_apig_material(:'jid',1,:'token')->'originSecret',:'tb'::jsonb,'serving provider ciphertext');
select ok(position(repeat('B',95) in :'job')=0,'no secret on job');
select ok(amux.app_api_apig_finish(:'jid',1,:'token',repeat('a',64),'c','s','r','rule'),'DNS publication accepted');
select amux.app_api_apig_origin_next(:'env','worker',30) second_job \gset
select (:'second_job'::jsonb->>'jobId')::uuid jid2,(:'second_job'::jsonb->>'lease')::uuid token2 \gset
select isnt(:'second_job'::jsonb->>'edgeId',:'job'::jsonb->>'edgeId','other consumer can now publish');
select ok(not amux.app_api_apig_finish(:'jid2',1,:'token2',repeat('b',64),'c2','other','r','rule2'),'service cannot be rebound');
select ok(amux.app_api_apig_finish(:'jid2',1,:'token2',repeat('b',64),'c2','s','r','rule2'),'shared service retained');
select amux.app_api_origin_secret(:'a',:'ea',:'admin','reset',
 jsonb_build_object('id',:'ca'::jsonb->>'id','ciphertext',repeat('X',95)||'='),1) candidate_a \gset
select amux.app_api_origin_secret(:'b',:'eb',:'admin','reset',
 jsonb_build_object('id',:'tb'::jsonb->>'id','ciphertext',repeat('Y',95)||'='),1) candidate_b \gset
select is(amux.app_api_apig_key_status(:'admin',:'a',:'ea',:'env')->>'status','available',
 'provider reset cannot invalidate its own caller deployment');
select is(amux.app_api_b1_serving(:'b',:'eb',:'env')#>'{material,originSecret}',:'tb'::jsonb,
 'pending credential never replaces serving evidence');
select is(amux.app_api_apig_origin_next(:'env','worker',30),null::jsonb,'no new grants while reset pending');
select is(amux.app_api_origin_next(:'env',30),null::jsonb,'do not verify an older serving key');
select amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',:'req',null,null,null,null);
select is(amux.app_api_apig_next(:'env','old',30),null::jsonb,'legacy client cannot withdraw DNS route');
select amux.app_api_apig_origin_next(:'env','worker',30) denial \gset
select is(:'denial'::jsonb#>>'{previousOrigin,attemptId}',:'ta','withdrawal pins actual serving attempt');
select ok(amux.app_api_apig_finish((:'denial'::jsonb->>'jobId')::uuid,2,(:'denial'::jsonb->>'lease')::uuid,
 repeat('a',64),null,null,null,null),'withdrawal allowed while reset pending');
select is(amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',:'req',null,null,null,null)->>'status',
 'revocation_confirmed','replayed revoke observes confirmation');
select is(amux.app_api_apig_origin_next(:'env','replay',30),null::jsonb,'replayed revoke schedules no new grant');
reset role;
select ok(exists(select from amux.app_api_apig_rules r join amux.app_api_apig_routes t using(gateway_environment_id,target_environment_id,method,path)
 join amux.app_api_environment_edges e on e.id=r.edge_id
 where r.edge_id=:'req2' and e.revoked_at is null and r.rule_id is not null
   and t.route_id='r' and t.bound_service_id='s' and t.bound_origin->>'attemptId'=:'ta'),
 'sibling consumer retains the shared route, DNS service and serving deployment');
set local role service_role;
select amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',:'req2',null,null,null,null);
select amux.app_api_apig_origin_next(:'env','last',30) last_job \gset
select is(:'last_job'::jsonb->>'serviceId','s','last withdrawal still identifies the shared DNS service');
select ok(amux.app_api_apig_finish((:'last_job'::jsonb->>'jobId')::uuid,2,(:'last_job'::jsonb->>'lease')::uuid,
 repeat('b',64),null,null,null,null),'last consumer removed during reset');
select ok(amux.app_api_origin_secret(:'b',:'eb',null,'read',null,null)=:'candidate_b'::jsonb,
 'final withdrawal preserves pending provider key');
select ok(amux.app_api_b1_serving(:'b',:'eb',:'env')#>'{material,originSecret}'=:'tb'::jsonb,
 'final withdrawal also preserves the serving key');
reset role;
select pg_temp.accept_origin(:'b',:'eb',:'env');
set local role service_role;
select is(amux.app_api_apig_origin_next(:'env','recovered',30),null::jsonb,
 'late successful redeployment after reset cannot resurrect either authorization');
reset role;
select * from finish();
rollback;
