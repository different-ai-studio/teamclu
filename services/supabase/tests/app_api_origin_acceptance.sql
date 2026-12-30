begin;
select no_plan();
\i fixtures/app_api_origin_inventory.psql
select gen_random_uuid() req,gen_random_uuid() sid,
 jsonb_build_object('callerAppId',:'a','callerAppEnvironmentId',:'ea','operationId',:'op','method','GET','path',:'path') input \gset
select format('select amux.app_api_apig_manage(''grant'',%L,%L,%L,%L,%L,%L,%L,repeat(''Q'',95)||''='')',
 :'admin',:'b',:'eb',:'req',:'env',:'input',:'sid') grant_sql \gset
set local role service_role;
select throws_ok(format('select amux.app_api_prepare_environment_edge(%L,%L,%L,%L,%L,%L,''GET'',%L,%L,gen_random_uuid())',
 :'actor',:'a',:'ea',:'b', :'eb',:'op',:'path',
 amux.app_api_resolve_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path')),'PT409','app_api_origin_rule_required',
 'legacy edge preparation cannot bypass origin checks');
select throws_ok(:'grant_sql','PT409','app_api_origin_not_passed','cannot grant before deployment');
select is(amux.app_api_origin_next(:'env',30),null::jsonb,'no work before deployment');
reset role;
select pg_temp.deploy_origin(:'b',:'eb');
set local role service_role;
select amux.app_api_origin_next(:'env',30) j \gset
select is(:'j'::jsonb->>'secretId',:'tb'::jsonb->>'id','only a reference is leased');
select ok(not (:'j'::jsonb ? 'ciphertext'),'claim contains no credential');
select is(amux.app_api_origin_next(:'env',30),null::jsonb,'exclusive lease');
select ok(not amux.app_api_origin_writing(:'eb',gen_random_uuid()),'wrong lease cannot fence deployment');
select ok(amux.app_api_origin_writing(:'eb',(:'j'::jsonb->>'lease')::uuid),'write interlock acquired');
reset role;
select throws_ok(format('select pg_temp.deploy_origin(%L,%L)',:'b',:'eb'),'PT409','app_api_origin_check_running',
 'a live check fences a concurrent deployment before FC writes');
set local role service_role;
select ok(not amux.app_api_origin_written(:'eb',gen_random_uuid()),'wrong lease cannot release interlock');
select ok(amux.app_api_origin_written(:'eb',(:'j'::jsonb->>'lease')::uuid),'release after readback');
savepoint ordinary_probe;
reset role;
select lives_ok(format('select pg_temp.deploy_origin(%L,%L)',:'b',:'eb'),'ordinary checks do not obstruct deployment');
set local role service_role;
select ok(not amux.app_api_origin_finish(:'eb',(:'j'::jsonb->>'lease')::uuid,'passed',null),'old deployment cannot pass');
rollback to ordinary_probe;
select ok(amux.app_api_origin_current(:'eb',(:'j'::jsonb->>'lease')::uuid),'claim current');
select ok(not amux.app_api_origin_current(:'bt',(:'j'::jsonb->>'lease')::uuid),'wrong environment');
select ok(amux.app_api_origin_finish(:'eb',(:'j'::jsonb->>'lease')::uuid,'failed','missing'),'failed check recorded');
select is(amux.app_api_origin_next(:'env',30),null::jsonb,'terminal failure is not polled');
select throws_ok(:'grant_sql','PT409','app_api_origin_not_passed','failure blocks new access');
select is(amux.app_api_origin_acceptance(:'b',:'eb',:'admin','recheck')->>'status','pending','manual retry');
select amux.app_api_origin_next(:'env',30) j \gset
select ok(amux.app_api_origin_finish(:'eb',(:'j'::jsonb->>'lease')::uuid,'passed',null),'passed');
select is(amux.app_api_origin_acceptance(:'b',:'eb',:'admin','status')->>'status','passed','current passed');
select is(amux.app_api_origin_next(:'env',30),null::jsonb,'no periodic inspection');
select lives_ok(:'grant_sql','grant after acceptance');
reset role;
select ok(not has_function_privilege(r,f,'execute'),r||' denied '||f)
 from unnest(array['anon','authenticated']) r cross join unnest(array[
 'amux.app_api_origin_writing(uuid,uuid)','amux.app_api_origin_written(uuid,uuid)',
 'amux.app_api_origin_next(uuid,integer)','amux.app_api_origin_current(uuid,uuid)',
 'amux.app_api_origin_finish(uuid,uuid,text,text)','amux.app_api_origin_acceptance(uuid,uuid,uuid,text)',
 'amux.app_api_apig_origin_next(uuid,text,integer)']) f;
select ok(not has_table_privilege('service_role','amux.app_api_origin_checks','select'),'no direct queue access');
set local role service_role;
select throws_ok(format('select amux.app_api_origin_acceptance(%L,%L,%L,''recheck'')',:'b',:'eb',:'writer'),
 'PT403',null,'ordinary writer cannot force acceptance');
select amux.app_api_origin_acceptance(:'b',:'eb',:'admin','recheck');
select amux.app_api_origin_next(:'env',30) old_job \gset
select ok(not amux.app_api_origin_finish(:'eb',(:'old_job'::jsonb->>'lease')::uuid,'failed','unsafe detail'),
 'reject arbitrary error details');
reset role;
update amux.app_api_origin_checks set lease_until=now()-interval '1 minute' where environment_id=:'eb';
set local role service_role;
select ok(not amux.app_api_origin_finish(:'eb',(:'old_job'::jsonb->>'lease')::uuid,'passed',null),'expired ACK');
select amux.app_api_origin_next(:'env',30) retry \gset
select ok(amux.app_api_origin_finish(:'eb',(:'retry'::jsonb->>'lease')::uuid,'unknown','unavailable'),'unknown recorded');
select is(amux.app_api_origin_next(:'env',30),null::jsonb,'retry delayed');
reset role;
update amux.app_api_origin_checks set due_at=clock_timestamp() where environment_id=:'eb';
set local role service_role;
select amux.app_api_origin_next(:'env',30) stale \gset
select amux.app_api_origin_secret(:'b',:'eb',:'admin','reset',
 jsonb_build_object('id',:'tb'::jsonb->>'id','ciphertext',repeat('Y',95)||'='),1) candidate \gset
select ok(not amux.app_api_origin_finish(:'eb',(:'stale'::jsonb->>'lease')::uuid,'passed',null),'old ACK after reset denied');
select is(amux.app_api_origin_next(:'env',30),null::jsonb,'reset waits for deployment');
reset role;
select pg_temp.deploy_origin(:'b',:'eb');
set local role service_role;
select amux.app_api_origin_next(:'env',30) replacement \gset
select is(:'replacement'::jsonb->>'credentialRevision','2','redeployment queues the latest key');
select amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',:'req',null,null,null,null);
select amux.app_api_origin_finish(:'eb',(:'replacement'::jsonb->>'lease')::uuid,'passed',null);
reset role;
select ok(exists(select from amux.app_api_environment_edges where id=:'req' and revoked_at is not null),
 'a late application check cannot restore an edge');
select ok(not amux.app_api_apig_verified(:'env',:'eb',current_deployment_id,'4',api_serving_epoch,binding_revision),
 'legacy verifier rejects an Origin deployment even with a deployed APIG grant')
 from amux.app_environments where id=:'eb';
select * from finish();
rollback;
