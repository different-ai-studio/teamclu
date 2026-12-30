begin;
select no_plan();
\i fixtures/app_api_apig_synthetic.psql
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
insert into amux.app_api_apig_gateways values(:'env','gw-private','123','cn-hangzhou','env','api');
select gen_random_uuid() req,gen_random_uuid() sid,
 jsonb_build_object('callerAppId',:'a','callerAppEnvironmentId',:'ea','operationId',:'op','method','GET','path',:'path') input \gset
select format('select amux.app_api_apig_manage(''grant'',%L,%L,%L,%L,%L,%L,%L,repeat(''Q'',95)||''='')',
 :'admin',:'b',:'eb',:'req',:'env',:'input',:'sid') grant_sql,
 format('select amux.app_api_apig_manage(''revoke'',%L,%L,%L,%L,null,null,null,null)',
 :'admin',:'b',:'eb',:'req') revoke_sql \gset
set local role service_role;
select throws_ok(replace(:'grant_sql',:'admin',:'writer'),'PT403',null,'non-admin cannot grant');
select throws_ok(replace(:'grant_sql',:'env',:'other'),'PT409',null,'gateway mismatch');
select is(amux.app_api_apig_manage('grant',:'admin',:'b',:'eb',:'req',:'env',:'input',:'sid',repeat('Q',95)||'='),
 jsonb_build_object('edgeId',:'req','status','pending_deployment'),'authenticated grant is not a publication');
select is(amux.app_api_apig_manage('get',:'admin',:'b',:'eb',:'req',null,null,null,null)->>'status',
 'pending_deployment','read through same role');
select throws_ok(replace(:'revoke_sql',:'admin',:'writer'),'PT403',null,'non-admin cannot revoke');
select throws_ok(replace(:'revoke_sql',:'eb',:'bt'),'PT404',null,'other target environment cannot revoke');
-- Service-only controller needs a current lease and a pinned FC binding.
reset role;
update amux.app_environments set generation=1 where id in (:'ea',:'eb');
insert into amux.app_environment_deployments(environment_id,status,generation,source_ref,verified_at,finished_at)
 select id,'succeeded',generation,'fixture',now(),now() from amux.app_environments where id in (:'ea',:'eb');
update amux.app_environments e set current_deployment_id=d.id,latest_attempt_id=d.id
 from amux.app_environment_deployments d where d.environment_id=e.id and e.id in (:'ea',:'eb');
select current_deployment_id ca,binding_revision cr,api_serving_epoch ce from amux.app_environments where id=:'ea' \gset
select current_deployment_id ta,binding_revision tr,api_serving_epoch te from amux.app_environments where id=:'eb' \gset
set local role service_role;
select amux.app_api_scoped_binding(:'env',:'a',:'ea','caller') binding \gset
select ok(amux.app_api_apig_deployed(:'req',1,:'binding',:'ca',:'ta',:'cr',:'tr',:'ce',:'te'),'observe delivery');
select amux.app_api_apig_claim(:'env','worker',30) claim \gset
select is(:'claim'::jsonb#>>'{context,apigReady}','true','APIG placement without legacy Kong enrollment');
select (:'claim'::jsonb->>'jobId') jid,(:'claim'::jsonb->>'lease') lease \gset
select is(amux.app_api_apig_material(:'jid',1,:'lease'),null::jsonb,'no unverified FC origin');
reset role;
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
 manager,external_id,generation,evidence) values(:'eb','function','123','cn-hangzhou','function:fc-710',
 'platform','fc-710',1,jsonb_build_object('functionName','test-fn','apigDeploymentId',:'ta','apigQualifier','4'));
set local role service_role;
select is(amux.app_api_apig_material(:'jid',1,gen_random_uuid()),null::jsonb,'no secret without a lease');
select is(amux.app_api_apig_material(:'jid',1,:'lease')#>>'{secret,id}',:'sid','only bound secret');
select is(amux.app_api_apig_material(:'jid',1,:'lease')#>>'{backend,qualifier}','4','only pinned FC version');
savepoint reclaimed;
reset role;
update amux.app_api_apig_jobs set lease_until=now()-interval '1 second' where id=:'jid';
set local role service_role;
select amux.app_api_apig_claim(:'env','reclaimer',30) taken \gset
select ok(amux.app_api_apig_finish(:'jid',1,(:'taken'::jsonb->>'lease')::uuid,repeat('a',64),'consumer','service','route','rule'),'replacement succeeded');
select amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',:'req',null,null,null,null);
reset role;
select ok((select recheck_after is not null from amux.app_api_apig_jobs where id=:'jid'),'lost lease remains uncertain across successful replacement');
rollback to reclaimed;
savepoint expired;
reset role;
update amux.app_api_apig_jobs set lease_until=now()-interval '1 second' where id=:'jid';
set local role service_role;
select ok(amux.app_api_apig_deployed(:'req',1,:'binding',:'ca',:'ta',:'cr',:'tr',:'ce',:'te'),'expired claim queued again');
select amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',:'req',null,null,null,null);
reset role;
select ok((select recheck_after is not null from amux.app_api_apig_jobs where id=:'jid'),'expired worker remains uncertain after requeue');
rollback to expired;
select is(amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',:'req',null,null,null,null)->>'status',
 'revoking','queue withdrawal after gateway disabled');
select amux.app_api_apig_claim(:'env','worker',30) job \gset
select ok(amux.app_api_apig_finish((:'job'::jsonb->>'jobId')::uuid,2,(:'job'::jsonb->>'lease')::uuid,
 repeat('b',64),null,null,null,null),'acknowledge withdrawal');
select is(amux.app_api_apig_manage('get',:'admin',:'b',:'eb',:'req',null,null,null,null)->>'status',
 'revoking','first absence cannot discharge an interrupted grant');
select throws_ok(replace(:'grant_sql',:'req',gen_random_uuid()::text),'PT409','apig_withdrawal_pending','block fresh edge until second readback');
select throws_ok(:'grant_sql','PT409',null,'cannot resurrect revoked edge');
select is(amux.app_api_apig_material(:'jid',1,:'lease'),null::jsonb,'withdrawal fences secret');
select ok(not amux.app_api_apig_finish(:'jid',1,:'lease',repeat('a',64),'consumer','service','route','rule'),
 'late publication ACK cannot restore a withdrawn lease');
select ok(not amux.app_api_apig_finish((:'job'::jsonb->>'jobId')::uuid,2,(:'job'::jsonb->>'lease')::uuid,
 repeat('b',64),null,null,null,null),'replaying a withdrawal ACK cannot count as a second readback');
savepoint lost_process;
reset role;
select ok((select recheck_after is not null from amux.app_api_apig_jobs where id=:'jid'),'remember interrupted grant on disk');
update amux.app_api_apig_jobs set recheck_after=now()-interval '1 second' where id=:'jid';
set local role service_role;
select amux.app_api_apig_next(:'env','restart',30) retry \gset
select ok((:'retry'::jsonb->>'withdrawal')::boolean,'recheck after old worker disappears');
select is(amux.app_api_apig_next(:'env','second',30),null::jsonb,'do not repeatedly steal withdrawal');
select ok(amux.app_api_apig_finish((:'retry'::jsonb->>'jobId')::uuid,2,(:'retry'::jsonb->>'lease')::uuid,
 repeat('b',64),null,null,null,null),'second absence after interrupted grant');
select is(amux.app_api_apig_manage('get',:'admin',:'b',:'eb',:'req',null,null,null,null)->>'status',
 'revocation_confirmed','second readback confirms withdrawal');
reset role;
select ok((select recheck_after>now() from amux.app_api_apig_jobs where edge_id=:'req' and withdrawal),
 'schedule a low-frequency readback for unbounded late writes');
update amux.app_api_apig_jobs set recheck_after=now()-interval '1 second' where edge_id=:'req' and withdrawal;
set local role service_role;
select ok((amux.app_api_apig_next(:'env','drift',30)->>'withdrawal')::boolean,'recover drift after second ACK');
rollback to lost_process;
select ok(amux.app_api_apig_repair(:'jid'),'late grant requeues current withdrawal');
select is(amux.app_api_apig_manage('get',:'admin',:'b',:'eb',:'req',null,null,null,null)->>'status',
 'revoking','late write invalidates absence readback');
reset role;
select ok(not has_function_privilege(r,'amux.app_api_apig_manage(text,uuid,uuid,uuid,uuid,uuid,jsonb,uuid,text)','execute'),
 r||' cannot invoke service boundary') from unnest(array['anon','authenticated']) r;
select * from finish();
rollback;
