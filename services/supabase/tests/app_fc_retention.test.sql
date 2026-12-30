begin;
select no_plan();
\i fixtures/app_fc_switch.psql
select pg_temp.sw(:'f3','alias',:'done3');
select pg_temp.sw(:'f3','verified',:'done3');
select pg_temp.sw(:'f3','finish',:'done3');
select :'bound'::jsonb->'target' t, jsonb_build_object('pairs',jsonb_build_array(:'a'||'/'||:'et')) selection \gset
select ok(not has_function_privilege('authenticated','amux.fc_gc(text,jsonb)','execute'),'service only');
set local role service_role;
select throws_ok('delete from amux.app_fc_references','42501',null,'service cannot drop holds');
select ok(not has_function_privilege('authenticated','amux.fc_uninstall(text,jsonb)','execute'),'worker only');
select ok(not has_function_privilege('authenticated','amux.environment_maintenance(text,uuid)','execute'),'maintenance restricted to service');
select is(amux.environment_maintenance('list',null)#>>'{0,plan,serving}','43','preview resolves stable serving identity');
select is(amux.environment_maintenance('schedule',null)#>>'{0,environmentId}',:'et','scheduler uses actual environment');
select is(amux.environment_maintenance('list',:'et'),'[]'::jsonb,'exclusive cursor');
select throws_ok($$select amux.environment_maintenance('claim',null)$$,'PT400',null,'discovery cannot claim');
select is(amux.fc_gc('list',:'selection')#>'{0,candidates}','[]'::jsonb,'recent two retained');
reset role;
select throws_ok(format('select pg_temp.op(%L,''begin'',%L)',:'et',jsonb_build_object('kind','undeploy',
 'expectedRevision',pg_temp.op(:'et','read')->>'revision','idempotencyKey','old')),'PT409',null,'idle legacy uninstall denied');
savepoint offline;
select amux.begin_fc_uninstall(:'u',:'a',:'et',jsonb_build_object('kind','undeploy',
 'expectedRevision',pg_temp.op(:'et','read')->>'revision','idempotencyKey','offline')) off_f \gset
select throws_ok(format('select amux.environment_uninstall(''claim'',%L)',:'off_f'),'PT409',null,'legacy heartbeat refused');
select is(amux.environment_maintenance('uninstall',null)->0,:'off_f'::jsonb,'exact pending operation');
select is(amux.environment_maintenance('uninstall',:'a'),'[]'::jsonb,'uninstall app cursor');
select amux.fc_uninstall('claim',:'off_f') job \gset
select is(amux.environment_maintenance('uninstall',null),'[]'::jsonb,'active lease hidden');
select is(:'job'::jsonb#>>'{inventory,serving}','43','uninstall owner gets pinned inventory');
select amux.fc_uninstall('start',(:'job'::jsonb->'lease')||jsonb_build_object('step',step)),
 amux.fc_uninstall('complete',(:'job'::jsonb->'lease')||jsonb_build_object('step',step))
 from unnest(array['httpTrigger','originDomain','aliases']) step;
select (:'job'::jsonb->'lease')||'{"step":"versions","versionId":"42"}'::jsonb page1 \gset
select amux.fc_uninstall('start',:'page1');
select throws_ok(format('select amux.fc_uninstall(''complete'',%L)',:'page1'),'PT409',null,'no bulk completion');
select throws_ok(format('select amux.fc_uninstall(''page'',%L)',:'page1'::jsonb||'{"versionId":"999"}'),'PT409',null,'foreign page');
select is(amux.fc_uninstall('page',:'page1'),'true'::jsonb,'one confirmed ID and release lease');
select throws_ok(format('select amux.fc_uninstall(''page'',%L)',:'page1'),'55000',null,'expired worker');
select amux.fc_uninstall('claim',:'off_f') job \gset
select is(:'job'::jsonb#>'{inventory,versions}',jsonb_build_object('43',:'f3'::jsonb->>'operationId'),'resume remaining only');
select (:'job'::jsonb->'lease')||'{"step":"versions","versionId":"43"}'::jsonb page2 \gset
select amux.fc_uninstall('start',:'page2');
select amux.fc_uninstall('page',:'page2');
select amux.fc_uninstall('claim',:'off_f') job \gset
select is(:'job'::jsonb#>'{inventory,versions}','{}'::jsonb,'all versions confirmed');
select amux.fc_uninstall('start',(:'job'::jsonb->'lease')||jsonb_build_object('step',step)),
 amux.fc_uninstall('complete',(:'job'::jsonb->'lease')||jsonb_build_object('step',step))
 from unnest(array['versions','function']) step;
select is(amux.fc_uninstall('finish',:'job'::jsonb->'lease'),'true'::jsonb,'finish only after removal');
select is((select count(*) from amux.app_environment_fc_versions where status<>'deleted'),0::bigint,'history marked gone');
select throws_ok(format('select pg_temp.op(%L,''begin'',%L)',:'et',jsonb_build_object('kind','deploy',
 'expectedRevision',pg_temp.op(:'et','read')->>'revision','idempotencyKey','old','token','old','attemptId',gen_random_uuid(),'revision','abc')),
 'PT409',null,'offline does not permit legacy deployment');
update amux.app_environments set lifecycle='purging',latest_attempt_id=null where id=:'et';
delete from amux.app_environment_operations where environment_id=:'et';
select is((select count(*) from amux.app_environment_fc_versions where environment_id=:'et'),0::bigint,
 'only terminal purge can remove offline version history');
rollback to offline;
-- Prepend older successful publications and two proven, unswitched failures.
with o as (insert into amux.app_environment_operations(app_id,environment_id,generation,actor_id,binding_revision,
 kind,request_key,begin_hash,state,finished_at)
 select :'a',:'et',n,gen_random_uuid(),1,'adopt','history-'||n,'hash',case when n>5 then 'failed' else 'succeeded' end,
 now()-interval '2 days' from generate_series(1,7) n returning *)
insert into amux.app_environment_fc_versions(app_id,environment_id,operation_id,account_id,region,function_id,function_name,
 version_id,source,status,switched_at,failed_at)
 select :'a',:'et',o.id,'123','cn-hangzhou','fn',:'fname',o.generation::text,'adopt',
 case when generation>5 then 'failed' else 'retained' end,
 case when generation<=5 then now()-interval '8 days'+generation*interval '1 day' end,
 case when generation=6 then now()-interval '23 hours 59 minutes' when generation=7 then now()-interval '24 hours' end from o;
select is(amux.fc_gc('list',:'selection')#>'{0,candidates}' is not null,true,'scan idle');
select jsonb_path_query_array(amux.fc_gc('list',:'selection'),'$[0].candidates[*].versionId') ids \gset
select is(:'ids'::jsonb,'["1","2","7"]'::jsonb,'five newest original publications and 24h boundary');
savepoint rollback_order;
-- Age the real version 42 out of the latest five. A real rollback must
-- protect 42 without displacing the fifth newest version (2).
update amux.app_environment_fc_versions set switched_at=now()-interval '14 days' where version_id='42';
select jsonb_build_object('requestId',gen_random_uuid(),'requestHash',repeat('b',64),'reason','restore',
 'expectedGeneration',:'f3'::jsonb->>'generation','expectedServingId',:'f3'::jsonb->>'attemptId',
 'previewDigest',repeat('e',64)) req \gset
select amux.fc_rollback(:'u',:'a',:'et',(:'f2'::jsonb->>'attemptId')::uuid,'begin',:'req')->'fence' rb \gset
select :'done'::jsonb||jsonb_build_object('from','43','entry',(:'done'::jsonb->'entry')||'{"mode":"stable"}',
 'targetDeploymentId',:'f2'::jsonb->>'attemptId','evidence',:'ev'::jsonb) back \gset
select is(amux.fc_gc('list',:'selection'),'[]'::jsonb,'active rollback fences cleanup');
select pg_temp.sw(:'rb','alias',:'back');
select pg_temp.sw(:'rb','verified',:'back');
select pg_temp.sw(:'rb','finish',:'back');
select is(jsonb_path_query_array(amux.fc_gc('list',:'selection'),'$[0].candidates[*].versionId'),'["1","7"]'::jsonb,
  'rollback to 42 protects live plus latest five with no publication refresh');
rollback to rollback_order;
savepoint approval;
update amux.app_environment_fc_versions set switched_at=now()-interval '14 days' where version_id='42';
insert into amux.app_release_references(release_id,kind,reference_id)
 select release_id,'approval',gen_random_uuid() from amux.app_environment_deployments where id=(:'f2'::jsonb->>'attemptId')::uuid;
select is(jsonb_path_query_array(amux.fc_gc('list',:'selection'),'$[0].candidates[*].versionId'),'["1","7"]'::jsonb,
  'B2 pending approval protects old release');
rollback to approval;
insert into amux.app_fc_references(publisher,kind,reference_id) select operation_id,'rollback',gen_random_uuid()
 from amux.app_environment_fc_versions where version_id='2';
select is(jsonb_path_query_array(amux.fc_gc('list',:'selection'),'$[0].candidates[*].versionId'),'["1","7"]'::jsonb,'held target');
savepoint frozen;
update amux.app_environments set frozen=true where id=:'et';
select is(amux.fc_gc('list',:'selection'),'[]'::jsonb,'frozen');
rollback to frozen;
savepoint recycle;
update amux.app_environments set lifecycle='recycled' where id=:'et';
select is(amux.fc_gc('list',:'selection'),'[]'::jsonb,'recycle is never a GC source');
rollback to recycle;
select (amux.fc_gc('list',:'selection')->0)||'{"versionId":"1"}'::jsonb claim_gc \gset
select throws_ok(format('select amux.fc_gc(''claim'',%L)',:'claim_gc'::jsonb||'{"revision":"99"}'),'PT409',null,'revision changed');
select throws_ok(format('select amux.fc_gc(''claim'',%L)',:'claim_gc'::jsonb||'{"versionId":"2"}'),'PT409',null,'hold rechecked');
set local role service_role;
select ok(not has_function_privilege('authenticated','amux.fc_gc_cancel(jsonb)','execute'),'no client cancellation');
savepoint failed_source;
select amux.fc_gc('claim',:'claim_gc'::jsonb||'{"versionId":"7"}') failed_ticket \gset
select is(amux.fc_gc_cancel(:'failed_ticket'),'true'::jsonb,'service can cancel unswitched claim');
reset role;
select is((select status from amux.app_environment_fc_versions where version_id='7'),'failed','restore original failure');
rollback to failed_source;
select amux.fc_gc('claim',:'claim_gc') ticket \gset
select throws_ok(format('select amux.fc_gc(''claim'',%L)',:'claim_gc'),'PT409',null,'two workers');
reset role;
select throws_ok($$insert into amux.app_fc_references select operation_id,'approval',gen_random_uuid()
 from amux.app_environment_fc_versions where version_id='1'$$,'PT409',null,'cannot pin deleting version');
savepoint not_sent;
select throws_ok(format('select amux.fc_gc_cancel(%L)',:'ticket'::jsonb||'{"versionId":"2"}'),'PT409',null,'wrong ticket');
select is(amux.fc_gc_cancel(:'ticket'),'true'::jsonb,'cancel only known pre-dispatch');
select is((select status from amux.app_environment_fc_versions where version_id='1'),'retained','restore original status');
select throws_ok(format('select amux.fc_gc_cancel(%L)',:'ticket'),'PT409',null,'one-use');
update amux.app_fc_scans set scanned_at=now()-interval '25 hours';
select is(amux.fc_gc('list',:'selection')#>>'{0,candidates,0,pending}','false','later scan can retry');
rollback to not_sent;
savepoint lost_worker;
update amux.app_environment_operations set lease_until=now()-interval '1 minute' where id=(:'ticket'::jsonb->>'operationId')::uuid;
select is(amux.environment_maintenance('list',null)#>'{0,plan}','null'::jsonb,'preview skips leased inventory');
select is((select count(*) from amux.app_environment_operations where finished_at is null),1::bigint,'preview never reaps');
select is(amux.environment_maintenance('schedule',null)#>'{0,plan}','null'::jsonb,'worker crash preserves scan clock');
select is((select count(*) from amux.app_environment_operations where finished_at is null),0::bigint,'paged scheduler releases expired owner');
select is(amux.fc_gc('schedule',:'selection'),'[]'::jsonb,'worker crash does not reset scan clock');
select is((select count(*) from amux.app_environment_operations where finished_at is null),0::bigint,'expired gc owner released');
rollback to lost_worker;
select is(amux.fc_gc('unknown',:'ticket'),'true'::jsonb,'uncertain');
select is((select status from amux.app_environment_fc_versions where version_id='1'),'deleting','no blind retry');
select is((select count(*) from amux.app_environment_operations where finished_at is null),0::bigint,'no unrelated block');
select is(amux.fc_gc('list',:'selection'),'[]'::jsonb,'at most once per day');
select throws_ok(format('select amux.fc_gc(''absent'',%L)',:'ticket'),'PT409',null,'late receipt rejected');
update amux.app_fc_scans set scanned_at=now()-interval '25 hours';
select amux.fc_gc('list',:'selection')->0 tomorrow \gset
select is(:'tomorrow'::jsonb#>>'{candidates,0,pending}','true','unknown only rechecks absence');
select amux.fc_gc('claim',:'tomorrow'::jsonb||'{"versionId":"1"}') replay \gset
select throws_ok(format('select amux.fc_gc_cancel(%L)',:'replay'),'PT409',null,'cannot restore a prior unknown dispatch');
select is(amux.fc_gc('absent',:'replay'),'true'::jsonb,'readback of absence settles claim');
select is((select status from amux.app_environment_fc_versions where version_id='1'),'deleted','only confirmed absence marks deleted');
select is((select count(*) from amux.app_release_references where kind='deployment'),2::bigint,'release history unchanged');
select * from finish();
rollback;
