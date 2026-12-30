begin;
select no_plan();
\i fixtures/app_api_b1_entrypoints.psql
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
\i fixtures/app_api_b1_joint.psql
insert into amux.app_api_apig_gateways values(:'env','gw-private','123','cn-hangzhou','env','api');
select gen_random_uuid() req,gen_random_uuid() sid,
 jsonb_build_object('callerAppId',:'a','callerAppEnvironmentId',:'ea','operationId',:'op','method','GET','path',:'path') input \gset
set local role service_role;
-- This app is both a provider and a caller. Its own origin reset must not
-- invalidate its outgoing credential. The peer's reset must not unpin FC.
select amux.app_api_origin_secret(:'a',:'ea',:'admin','ensure',
 jsonb_build_object('id',gen_random_uuid(),'ciphertext',repeat('A',95)||'='),null) ca \gset
select amux.app_api_origin_secret(:'b',:'eb',:'admin','ensure',
 jsonb_build_object('id',gen_random_uuid(),'ciphertext',repeat('B',95)||'='),null) tb \gset
select amux.app_api_apig_manage('grant',:'admin',:'b',:'eb',:'req',:'env',:'input',:'sid',repeat('Q',95)||'=');
reset role;
select pg_temp.b1_joint_deploy(:'req','prod');
select current_deployment_id ta,binding_revision tr,api_serving_epoch te from amux.app_environments where id=:'eb' \gset
set local role service_role;
select ok(amux.app_api_apig_verified(:'env',:'eb',:'ta','4',:'te',:'tr'),'verified deployment');
select amux.app_api_origin_secret(:'a',:'ea',:'admin','reset',
 jsonb_build_object('id',:'ca'::jsonb->>'id','ciphertext',repeat('X',95)||'='),1) candidate_a \gset
select amux.app_api_origin_secret(:'b',:'eb',:'admin','reset',
 jsonb_build_object('id',:'tb'::jsonb->>'id','ciphertext',repeat('Y',95)||'='),1) candidate_b \gset
select is(amux.app_api_apig_key_status(:'admin',:'a',:'ea',:'env')->>'status','available',
 'provider reset cannot invalidate its own caller deployment');
select is(amux.app_api_b1_serving(:'b',:'eb',:'env')#>'{material,originSecret}',:'tb'::jsonb,
 'pending credential never replaces serving evidence');
select amux.app_api_apig_next(:'env','worker',30) job \gset
select is(:'job'::jsonb->>'edgeId',:'req','original authorization still usable');
select is(amux.app_api_apig_material((:'job'::jsonb->>'jobId')::uuid,1,(:'job'::jsonb->>'lease')::uuid)
 #>>'{backend,qualifier}','4','FC qualifier still matches the serving receipt');
reset role;
select * from finish();
rollback;
