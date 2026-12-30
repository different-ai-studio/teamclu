begin;
select no_plan();
\i fixtures/app_api_b1_entrypoints.psql
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
\i fixtures/app_api_b1_joint.psql
insert into amux.app_api_apig_gateways values(:'env','gw-private','123','cn-hangzhou','env','api');
select gen_random_uuid() edge \gset
select amux.app_api_apig_grant(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'edge',:'env',
 gen_random_uuid(),repeat('Q',95)||'=');
select pg_temp.b1_joint_deploy(:'edge','prod');
select reservation_id rid from amux.app_api_apig_rules where edge_id=:'edge' \gset
select current_deployment_id ta,binding_revision tr,api_serving_epoch te from amux.app_environments where id=:'eb' \gset
set local role service_role;
select ok(amux.app_api_apig_verified(:'env',:'eb',:'ta','4',:'te',:'tr'),'target version verified');
select amux.app_api_apig_next(:'env','first',30) first_job \gset
select ok(amux.app_api_apig_finish((:'first_job'::jsonb->>'jobId')::uuid,1,(:'first_job'::jsonb->>'lease')::uuid,
 repeat('a',64),'consumer','service','route','rule'),'initial publication acknowledged');
select amux.app_api_apig_rotate(:'admin',:'a',:'ea',:'env',gen_random_uuid(),:'rid');
select amux.app_api_apig_exit_next(:'env') proof \gset
select ok(amux.app_api_apig_exit_finish(:'proof',gen_random_uuid(),repeat('X',95)||'='),'old key disabled');
reset role;
select pg_temp.b1_joint_deploy(:'edge','prod');
set local role service_role;
select amux.app_api_apig_next(:'env','rotated',30) rotated \gset
select is(:'rotated'::jsonb->>'revision','2','replacement in flight');
select amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',:'edge',null,null,null,null);
select amux.app_api_apig_next(:'env','off',30) off_job \gset
select ok(amux.app_api_apig_finish((:'off_job'::jsonb->>'jobId')::uuid,3,(:'off_job'::jsonb->>'lease')::uuid,
 repeat('b',64),null,null,null,null),'first withdrawal check');
reset role;
update amux.app_api_apig_jobs set recheck_after=now()-interval '1 second'
 where id=(:'rotated'::jsonb->>'jobId')::uuid;
set local role service_role;
select coalesce(amux.app_api_apig_next(:'env','retry',30),'{}') retry \gset
select is(:'retry'::jsonb->>'jobId',:'off_job'::jsonb->>'jobId','recheck interrupted replacement, despite old publication');
select is(amux.app_api_apig_manage('get',:'admin',:'b',:'eb',:'edge',null,null,null,null)->>'status',
 'revoking','recheck remains mandatory until absence ACK');
select ok(amux.app_api_apig_finish((:'retry'::jsonb->>'jobId')::uuid,3,(:'retry'::jsonb->>'lease')::uuid,
 repeat('b',64),null,null,null,null),'second absence observed');
reset role;
select is((select recheck_source_id from amux.app_api_apig_jobs where edge_id=:'edge' and withdrawal),
 (:'rotated'::jsonb->>'jobId')::uuid,'periodic task is pinned to the interrupted rotation');
update amux.app_api_apig_jobs set recheck_after=now()-interval '1 second'
 where edge_id=:'edge' and withdrawal and recheck_after is not null;
set local role service_role;
select is(amux.app_api_apig_next(:'env','drift',30)->>'jobId',:'off_job'::jsonb->>'jobId',
 'periodic readback follows the interrupted replacement too');
select * from finish();
rollback;
