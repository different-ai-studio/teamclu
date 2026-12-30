begin;
select no_plan();
select ok(not has_function_privilege('authenticated','amux.app_change_request(text,jsonb)','execute')
 and has_function_privilege('service_role','amux.app_change_request(text,jsonb)','execute')
 and not has_table_privilege('service_role','amux.app_change_requests','insert,update,delete'),'only trusted RPC');
\i fixtures/app_promotion.psql
select '00000000-0000-0010-0000-000000000201' u, 'sha256:'||repeat('b',64) digest \gset
select jsonb_build_object('appId',app_id,'appEnvironmentId',id,'branch',branch,'bindingRevision',binding_revision::text,
 'repositoryId','github:12','commitSha',repeat('a',40),'treeSha',repeat('d',40)) pin from amux.app_environments where id=:'et' \gset
select jsonb_build_object('source',:'pin'::jsonb,'buildInputDigest',:'digest','migrationDigest',:'digest',
 'declarationDigest',:'digest','configKeys','[]'::jsonb,'artifact',jsonb_build_object('kind','zip','digest',:'digest',
   'versionId','v1+/=','crc64','18446744073709551615','size',42)) m \gset
create function pg_temp.start(e uuid,pin jsonb,k text,revision text default 'abc') returns jsonb language sql as $$
 select amux.begin_environment_release('00000000-0000-0010-0000-000000000201',(pin->>'appId')::uuid,e,
   jsonb_build_object('kind','deploy','expectedRevision',pg_temp.op(e,'read')->>'revision','idempotencyKey',k,
   'token',k,'attemptId',gen_random_uuid(),'revision',revision,'gitCommitSha',pin->>'commitSha','sourcePin',pin))
$$;
create function pg_temp.upload(e uuid,f jsonb) returns void language plpgsql as $$
begin
 perform pg_temp.op(e,'upload',f||jsonb_build_object('gitCommitSha',repeat('a',40),'archiveAttemptId',f->>'attemptId'));
 perform pg_temp.op(e,'uploaded',f||'{"fc_function_name":"fixture","fc_region":"cn-hangzhou"}');
end $$;
create function pg_temp.seal(f jsonb,m jsonb,c text default null) returns jsonb language sql as $$
 select amux.seal_release('00000000-0000-0010-0000-000000000201',(f->>'appId')::uuid,(f->>'environmentId')::uuid,f,m,c)
$$;
select pg_temp.start(:'et',:'pin','b',:'digest') f2 \gset
select pg_temp.upload(:'et',:'f2');
select jsonb_set(:'m','{artifact,locator}',to_jsonb('oss://sealed/app-releases/'||:'a'||'/'||
 (:'f2'::jsonb->>'attemptId')||'/'||repeat('9',64)||'/code.zip')) m \gset
select pg_temp.seal(:'f2',:'m')->>'releaseId' rid \gset
select amux.pin_environment_address(:'et','123','cn-hangzhou','fixture',null,(:'f2'::jsonb->>'generation')::bigint);
select :'f2'::jsonb||jsonb_build_object('gitCommitSha',repeat('a',40),'revision',:'digest','requestHash',repeat('b',64)) claim \gset
select pg_temp.op(:'et','claim',:'claim');
select pg_temp.op(:'et','finish',:'claim'::jsonb||jsonb_build_object('status','succeeded',
 'deployment',jsonb_build_object('runtime','zip','fc_endpoint','https://fixture.invalid','fc_status','live','git_commit_sha',repeat('a',40)),
 'functionBinding','{"name":"fixture","id":"fixture","triggerId":"http-fixture","account":"123","region":"cn-hangzhou"}'::jsonb));
select :'base'::jsonb||jsonb_build_object('kind','promotion','sourceEnvironmentId',:'et','releaseId',:'rid',
 'idempotencyKey','one','markdown','review') submit \gset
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
