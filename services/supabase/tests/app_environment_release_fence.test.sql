begin;
select no_plan();
-- Begin B1 race fixture
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_1b.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','initial','main') returning id ea \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','initial','main') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select pg_temp.cutover(true,pg_temp.secret_check_id());
insert into amux.app_env_vars(app_id,key,value) values(:'a','COLOR','blue');
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset
-- End B1 race fixture
create function pg_temp.op(e uuid,action text,body jsonb default '{}') returns jsonb language sql as $$
 select amux.environment_operation('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',e,action,body)
$$;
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

select pg_temp.start(:'et',:'pin','live',repeat('a',40)) f2 \gset
select jsonb_set(:'m','{artifact,locator}',to_jsonb('oss://sealed/app-releases/'||:'a'||'/'||
 (:'f2'::jsonb->>'attemptId')||'/'||repeat('9',64)||'/code.zip')) m \gset
select pg_temp.upload(:'et',:'f2');
select :'f2'::jsonb||jsonb_build_object('gitCommitSha',repeat('a',40),'revision',repeat('a',40),'requestHash',repeat('b',64)) claim \gset
select throws_ok(format('select pg_temp.op(%L,''claim'',%L)',:'et',:'claim'),'PT409','release_required','cannot claim an unsealed pinned build');
select pg_temp.seal(:'f2',:'m') rid \gset
select amux.pin_environment_address(:'et','123','cn-hangzhou','fixture',null,(:'f2'::jsonb->>'generation')::bigint);
select pg_temp.op(:'et','claim',:'claim');
select is(amux.environment_release_status(:'u',:'a',:'et')->>'state','deploying','unknown provider outcome stays protected');
select ok(not (amux.environment_release_status(:'u',:'a',:'et') ? 'deploymentReceipt'),'no live receipt until finish');
select throws_ok(format('select pg_temp.op(%L,''buildFailed'',%L)',:'et',:'f2'),'55000',null,'client cannot clear unknown claim');
select pg_temp.op(:'et','finish',:'claim'::jsonb||jsonb_build_object('status','succeeded',
 'deployment',jsonb_build_object('runtime','zip','fc_endpoint','https://fixture.invalid','fc_status','live','git_commit_sha',repeat('a',40)),
 'functionBinding','{"name":"fixture","id":"fixture","triggerId":"http-fixture","account":"123","region":"cn-hangzhou"}'::jsonb));

select is(amux.environment_release_status(:'u',:'a',:'et')->'deploymentReceipt', jsonb_build_object('status','live',
 'appEnvironmentId',:'et','attemptId',:'f2'::jsonb->>'attemptId','releaseId',:'rid'::jsonb->>'releaseId','artifactDigest',:'digest'),'live release receipt');
select is(pg_temp.op(:'et','replay',:'claim')->>'deploy_attempt_id',:'f2'::jsonb->>'attemptId','exact success replay');
select throws_ok(format('select pg_temp.op(%L,''replay'',%L)',:'et',:'claim'::jsonb||'{"requestHash":"changed"}'),'55000',null,'cannot change replay');
select ok(not (amux.environment_release_status(:'u',:'a',:'ea') ? 'deploymentReceipt'),'sibling isolated');
select pg_temp.start(:'et',:'pin','new',repeat('a',40)) f3 \gset
select ok(not (amux.environment_release_status(:'u',:'a',:'et') ? 'deploymentReceipt'),'new reservation supersedes receipt');
select throws_ok(format('select pg_temp.op(%L,''replay'',%L)',:'et',:'claim'),'55000',null,'old generation rejected');
select ok(not has_function_privilege('authenticated','amux.environment_release_status(uuid,uuid,uuid)','execute'),'private status rpc');
update amux.app_environment_operations set state='reserved',lease_until=clock_timestamp()-interval '1 second'
 where environment_id=:'et' and finished_at is null;
select is(amux.environment_release_status(:'u',:'a',:'et')->>'state','expired','expired reserved permits retry');
update amux.app_environment_operations set state='uploading',lease_until=clock_timestamp()-interval '1 second'
 where environment_id=:'et' and finished_at is null;
select is(amux.environment_release_status(:'u',:'a',:'et')->>'state','expired','expired uploading permits retry');
update amux.app_environment_operations set state='awaiting_build',lease_until=clock_timestamp()-interval '1 second'
 where environment_id=:'et' and finished_at is null;
select is(amux.environment_release_status(:'u',:'a',:'et')->>'state','expired','expired awaiting_build permits retry');
update amux.app_environment_operations set state='building',lease_until=clock_timestamp()-interval '1 second'
 where environment_id=:'et' and finished_at is null;
select is(amux.environment_release_status(:'u',:'a',:'et')->>'state','expired','expired building permits retry');
select is(amux.environment_release_status(:'u',:'a',:'et')->>'startedAt',null,'expired build no longer running');
select pg_temp.start(:'et',:'pin','retry',repeat('a',40)) retry \gset
select is(amux.environment_release_status(:'u',:'a',:'et')->>'state','reserved','next begin reclaims the old attempt');
select * from finish();
rollback;
