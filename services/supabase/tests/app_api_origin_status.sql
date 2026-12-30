begin;
select no_plan();
\i fixtures/app_api_origin_inventory.psql
set local role service_role;
select is(amux.app_api_origin_catalog(:'admin','diff',:'team',:'b',
 :'draft'::jsonb||jsonb_build_object('gatewayEnvironmentId',:'env'::text),null,null)->>'documentId',
 :'draft'::jsonb->>'documentId','legacy diff without an environment remains available');
select throws_ok(format('select amux.app_api_origin_catalog(%L,''diff'',%L,%L,%L,%L,null)',
 :'admin',:'team',:'b',:'draft'::jsonb||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'eb'),
 'PT409','app_api_context_conflict','cannot claim legacy document in scoped diff');
select is(amux.app_api_origin_status(:'b',:'bt',:'admin','status'),
 '{"status":"unconfigured","revision":null,"deploymentId":null,"checkedAt":null,"failure":null}'::jsonb,
 'sibling has no credential');
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','status'),
 '{"status":"pending_deployment","revision":1,"deploymentId":null,"checkedAt":null,"failure":null}'::jsonb,
 'registration waits for deployment');
select throws_ok(format('select amux.app_api_origin_status(%L,%L,%L,%L)',:'b',:'eb',:'writer',action),
 'PT403','app_api_forbidden','ordinary member denied '||action) from unnest(array['status','recheck']) action;
select throws_ok(format('select amux.app_api_origin_status(%L,%L,%L,''status'')',:'a',:'eb',:'admin'),
 'PT404',null,'wrong app rejected');
select throws_ok(format('select amux.app_api_origin_status(%L,%L,%L,''reset'')',:'b',:'eb',:'admin'),
 'PT422','invalid_action','no key mutation');
reset role;
select pg_temp.deploy_origin(:'b',:'eb');
select current_deployment_id dep from amux.app_environments where id=:'eb' \gset
set local role service_role;
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','status'),
 jsonb_build_object('status','pending','revision',1,'deploymentId',:'dep','checkedAt',null,'failure',null),
 'pending current deployment');
select amux.app_api_origin_next(:'env',30) job \gset
select amux.app_api_origin_finish(:'eb',(:'job'::jsonb->>'lease')::uuid,'failed','trigger');
select amux.app_api_origin_status(:'b',:'eb',:'admin','status') result \gset
select is(:'result'::jsonb,jsonb_build_object('status','failed','revision',1,'deploymentId',:'dep',
 'checkedAt',(:'result'::jsonb->>'checkedAt')::timestamptz,'failure','trigger'),'only safe failure fields');
select ok(:'result'::jsonb->>'checkedAt' is not null,'check time returned');
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','recheck')->>'status','pending','admin retries');
select amux.app_api_origin_next(:'env',30) job \gset
select amux.app_api_origin_finish(:'eb',(:'job'::jsonb->>'lease')::uuid,'unknown','unavailable');
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','status')->>'status','unknown','unknown remains distinct');
select amux.app_api_origin_status(:'b',:'eb',:'admin','recheck');
select amux.app_api_origin_next(:'env',30) job \gset
select amux.app_api_origin_finish(:'eb',(:'job'::jsonb->>'lease')::uuid,'passed',null);
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','status')->>'status','passed','current acceptance');
reset role;
savepoint drift;
update amux.app_api_scoped_origins set trigger_id='different' where app_environment_id=:'eb';
set local role service_role;
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','status')->>'status','pending','drift invalidates acceptance');
rollback to drift;
savepoint protection;
update amux.app_environments set protected=true where id=:'eb';
set local role service_role;
select lives_ok(format('select amux.app_api_origin_status(%L,%L,%L,''status'')',:'b',:'eb',:'admin'),
 'protected status remains readable');
select throws_ok(format('select amux.app_api_origin_status(%L,%L,%L,''recheck'')',:'b',:'eb',:'admin'),
 'PT409','app_api_context_conflict','protected retry rejected');
rollback to protection;
set local role service_role;
select amux.app_api_origin_secret(:'b',:'eb',:'admin','reset',
 jsonb_build_object('id',:'tb'::jsonb->>'id','ciphertext',repeat('Y',95)||'='),1) candidate \gset
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','status'),
 '{"status":"pending_deployment","revision":2,"deploymentId":null,"checkedAt":null,"failure":null}'::jsonb,
 'previous revision cannot satisfy reset');
reset role;
select ok(not has_function_privilege(r,'amux.app_api_origin_status(uuid,uuid,uuid,text)','execute'),r||' denied')
 from unnest(array['anon','authenticated']) r;
select * from finish();
rollback;
