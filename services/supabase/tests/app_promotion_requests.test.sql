begin;
select no_plan();
select ok(not has_function_privilege('authenticated','amux.app_change_request(text,jsonb)','execute')
 and has_function_privilege('service_role','amux.app_change_request(text,jsonb)','execute')
 and not has_table_privilege('service_role','amux.app_change_requests','insert,update,delete'),'only trusted RPC');
\i fixtures/app_promotion.psql
\i fixtures/app_promotion_release.psql
savepoint direct;
select amux.app_change_request('submit',:'submit') exempt \gset
select is(:'exempt'::jsonb->>'state','ready','default direct permits dual administrator');
select is(:'exempt'::jsonb->>'decidedBy',null,'no synthetic approval');
select is(amux.app_change_request('decide',:'base'::jsonb||jsonb_build_object('requestId',:'exempt'::jsonb->>'id',
 'decision','cancel'))->>'state','cancelled','direct request may be withdrawn before execution');
select ok(not exists(select from amux.app_release_references where release_id=:'rid' and kind='approval'),
 'unprepared direct request releases its hold');
rollback to direct;
select amux.app_change_request('policy',:'base'::jsonb||:'policy'::jsonb);
select amux.app_change_request('submit',:'submit') req \gset
select is(:'req'::jsonb->>'state','pending','requires human decision');
select is(amux.app_change_request('submit',:'submit'),:'req'::jsonb,'idempotent');
select throws_ok(format('select amux.app_change_request(''submit'',%L)',:'submit'::jsonb||'{"markdown":"changed"}'),
 'PT409',null,'changed body');
select throws_ok(format('select amux.app_change_request(''submit'',%L)',:'submit'::jsonb||'{"kind":"configuration"}'),
 'PT400',null,'configuration cannot change code');
select :'base'::jsonb||jsonb_build_object('requestId',:'req'::jsonb->>'id') ref \gset
select :'ref'::jsonb||jsonb_build_object('userId',:'reader','decision','approve') approve \gset
select throws_ok(format('select amux.app_change_request(''decide'',%L)',:'approve'),'PT409',null,'missing proof');
select ok(exists(select from amux.app_release_references where release_id=:'rid' and kind='approval'
  and reference_id=(:'req'::jsonb->>'id')::uuid),'approval pins exact release');
savepoint cancelled;
select is(amux.app_change_request('decide',:'ref'::jsonb||'{"decision":"cancel"}')->>'state','cancelled','applicant cancels');
select ok(not exists(select from amux.app_release_references where release_id=:'rid' and kind='approval'),
 'cancel releases the hold');
select is(amux.app_change_request('decide',:'ref'::jsonb||'{"decision":"cancel"}'),
 amux.app_change_request('detail',:'ref'),'exact cancellation retry');
select throws_ok(format('select amux.app_change_request(''decide'',%L)',:'ref'::jsonb||
 '{"decision":"cancel","reason":"changed"}'),'PT409',null,'reason change rejected');
rollback to cancelled;
select :'approve'::jsonb||'{"decision":"reject","reason":"blocked"}' rejection \gset
select amux.app_change_request('decide',:'rejection') rejected \gset
select is(amux.app_change_request('decide',:'rejection'),:'rejected'::jsonb,'exact rejection retry');
select throws_ok(format('select amux.app_change_request(''decide'',%L)',:'rejection'::jsonb||
 jsonb_build_object('userId',:'admin')),'PT409',null,'another actor cannot replay');
rollback to cancelled;
select amux.app_change_request('pin',:'ref'::jsonb||jsonb_build_object('targetSha',repeat('a',40)));
select throws_ok(format('select amux.app_change_request(''pin'',%L)',:'ref'::jsonb||
 jsonb_build_object('targetSha',repeat('c',40))),'PT409',null,'retry cannot repin');
select amux.app_change_request('attach',:'ref'::jsonb||jsonb_build_object('forgeProof',jsonb_build_object(
 'requestId',:'req'::jsonb->>'id','repositoryId','github:12','sourceBranch','main','targetBranch','main',
 'sourceSha',repeat('a',40),'targetSha',repeat('a',40),'expectedTreeSha',repeat('d',40),
 'prNumber',null,'mergeSha',null,'state','contained')));
select throws_ok(format('select amux.app_change_request(''decide'',%L)',:'ref'::jsonb||'{"decision":"approve"}'),
 'PT403',null,'no self approval');
savepoint drift;
update amux.app_environments set branch='other' where id=:'et';
select throws_ok(format('select amux.app_change_request(''decide'',%L)',:'approve'),'PT409',null,'source branch drift');
select throws_ok(format('select amux.app_change_request(''submit'',%L)',:'submit'::jsonb||'{"idempotencyKey":"two"}'),
 'PT409',null,'cannot submit previous branch');
rollback to drift;
update amux.app_environments set binding_revision=binding_revision+1 where id=:'ea';
select throws_ok(format('select amux.app_change_request(''decide'',%L)',:'approve'),'PT409',null,'target binding drift');
rollback to drift;
set local role service_role;
select amux.app_change_request('decide',:'approve') result \gset
reset role;
select is(:'result'::jsonb->>'state','ready','approval does not deploy');
select is((:'result'::jsonb->>'expiresAt')::timestamptz-(:'result'::jsonb->>'decidedAt')::timestamptz,
 interval '168 hours','exact validity period');
select throws_ok(format('select amux.app_change_request(''decide'',%L)',:'approve'::jsonb||'{"decision":"reject"}'),
 'PT409',null,'decision is final');
select * from finish();
rollback;
