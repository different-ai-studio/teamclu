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
select pg_temp.start(:'et',:'pin','a') f \gset
select pg_temp.upload(:'et',:'f');
select has_table('amux','app_release_references','independent retention');
select jsonb_set(:'m','{artifact,locator}',to_jsonb('oss://sealed/app-releases/'||:'a'||'/'||
 (:'f'::jsonb->>'attemptId')||'/'||repeat('9',64)||'/code.zip')) m \gset
select pg_temp.seal(:'f',:'m')->>'releaseId' r \gset
select ok(not has_table_privilege('service_role','amux.app_release_references','UPDATE')
 and not has_table_privilege('service_role','amux.app_release_reclaim_claims','DELETE'),'private holds and claims');
select ok(not has_function_privilege('authenticated','amux.environment_deployment_history(uuid,uuid,uuid,int,uuid)','execute')
 and not has_function_privilege('anon','amux.claim_release_reclaim(uuid,uuid)','execute'),'private RPCs');
select pg_temp.op(:'et','buildFailed',:'f');
select is(amux.claim_release_reclaim(:'a',:'r'),false,'undefined retention');
select pg_temp.start(:'et',:'pin','retry') f2 \gset
select pg_temp.upload(:'et',:'f2');
select is(pg_temp.seal(:'f2',:'m')->>'releaseId',:'r','reused object');
update amux.app_release_references set retain_until=now() where reference_id=(:'f'::jsonb->>'attemptId')::uuid;
select is(amux.claim_release_reclaim(:'a',:'r'),false,'second use retained');
update amux.app_release_references set retain_until=now();
select is(amux.claim_release_reclaim(:'a',:'r'),false,'running attempt');
savepoint success;
select amux.pin_environment_address(:'et','123','cn-hangzhou','fixture',null,(:'f2'::jsonb->>'generation')::bigint);
select :'f2'::jsonb||jsonb_build_object('gitCommitSha',repeat('a',40),'revision','abc','requestHash',repeat('b',64)) claim \gset
select pg_temp.op(:'et','claim',:'claim');
select pg_temp.op(:'et','finish',:'claim'::jsonb||jsonb_build_object('status','succeeded',
 'deployment',jsonb_build_object('runtime','zip','fc_endpoint','https://fixture.invalid','fc_status','live','git_commit_sha',repeat('a',40)),
 'functionBinding','{"name":"fixture","id":"fixture","triggerId":"http-fixture","account":"123","region":"cn-hangzhou"}'::jsonb));
select is(amux.claim_release_reclaim(:'a',:'r'),false,'serving deployment');
select ok(exists(select from jsonb_array_elements(amux.environment_deployment_history(:'u',:'a',:'et',10,null)->'items') x
  where x->>'attemptId'=(:'f2'::jsonb->>'attemptId') and (x->>'serving')::boolean),'serving marker');
insert into amux.app_environment_deployments(environment_id,status,created_at)
 values(:'et','failed',now()+interval '1 minute');
select amux.environment_deployment_history(:'u',:'a',:'et',1,null) first_page \gset
select ok(:'first_page'::jsonb#>>'{servingAttempt,attemptId}'=(:'f2'::jsonb->>'attemptId')
 and :'first_page'::jsonb#>>'{items,0,status}'='failed' and :'first_page'::jsonb->>'name'='test'
 and :'first_page'::jsonb->>'branch'='main' and :'first_page'::jsonb->>'bindingRevision'=(:'pin'::jsonb->>'bindingRevision')
 and :'first_page' not like '%oss://%', 'current summary outside the first page');
rollback to success;
select pg_temp.op(:'et','buildFailed',:'f2');
select is(amux.claim_release_reclaim(:'b',:'r'),false,'foreign app');
savepoint retained;
update amux.app_release_references set retain_until=now()+interval '1 day' where reference_id=(:'f2'::jsonb->>'attemptId')::uuid;
select is(amux.claim_release_reclaim(:'a',:'r'),false,'both attempts finished but only one reference expired');
update amux.app_environment_runtime set projection=projection||'{"fc_status":"not_deployed","fc_endpoint":null,"fc_function_name":null}' where environment_id=:'et';
select amux.environment_recycle(:'u',:'a',:'et','delete','{}');
update amux.app_recycle_batches set deleted_at=now()-interval '720 hours',purge_after=now();
select amux.environment_purge('claim',jsonb_build_object('appId',:'a')) j \gset
create function pg_temp.finish_purge(job jsonb) returns void language plpgsql as $$
declare step text;
begin
 foreach step in array array['identity','database','objects','repository','verify'] loop
   perform amux.environment_purge('start',job||jsonb_build_object('step',step));
   perform amux.environment_purge('complete',job||jsonb_build_object('step',step));
 end loop;
 perform amux.environment_purge('finish',job);
end $$;
select pg_temp.finish_purge(:'j');
select ok(not exists(select from amux.app_environment_deployments where environment_id=:'et')
 and exists(select from amux.app_release_references where release_id=:'r' and retain_until>now())
 and not amux.claim_release_reclaim(:'a',:'r'),'environment purge preserves release holds');
rollback to retained;
savepoint held;
insert into amux.app_release_references(release_id,kind,reference_id) values(:'r','rollback',gen_random_uuid());
select is(amux.claim_release_reclaim(:'a',:'r'),false,'rollback');
rollback to held;
insert into amux.app_release_references(release_id,kind,reference_id) values(:'r','approval',gen_random_uuid());
select is(amux.claim_release_reclaim(:'a',:'r'),false,'pending approval');
rollback to held;
update amux.app_environments set lifecycle='recycled' where id=:'et';
select is(amux.claim_release_reclaim(:'a',:'r'),false,'recycled');
rollback to held;
update amux.app_environment_deployments set recoverable=true where release_id=:'r';
select is(amux.claim_release_reclaim(:'a',:'r'),false,'recoverable');
rollback to held;
insert into amux.app_releases(app_id,manifest_digest,manifest) values(:'b','legacy',:'m');
select is(amux.claim_release_reclaim(:'a',:'r'),false,'ambiguous object ownership');
rollback to held;
insert into amux.app_releases(app_id,manifest_digest,manifest)
 values(:'a','legacy',jsonb_set(:'m','{artifact,locator}',to_jsonb(substr(:'m'::jsonb#>>'{artifact,locator}',14))));
select is(amux.claim_release_reclaim(:'a',:'r'),false,'bucketless legacy alias');
rollback to held;
select pg_temp.start(:'et',:'pin','reservation') f3 \gset
select is(amux.claim_release_reclaim(:'a',:'r'),false,'reserved operation');
rollback to held;
select ok(not amux.valid_release_zip((:'m'::jsonb->'artifact')-'versionId',:'a'),'unknown version cannot qualify');
select is(amux.claim_release_reclaim(:'a',:'r'),true,'last reference expired');
select is((select version_id from amux.app_release_reclaim_claims where release_id=:'r'),'v1+/=','claim names exact version');
select is(amux.claim_release_reclaim(:'a',:'r'),false,'only one cleanup owner');
select throws_ok(format('insert into amux.app_release_references(release_id,kind,reference_id) values(%L,''rollback'',gen_random_uuid())',:'r'),
 'PT409',null,'late reference');
select pg_temp.start(:'et',:'pin','late') f4 \gset
select pg_temp.upload(:'et',:'f4');
select throws_ok(format('select pg_temp.seal(%L,%L)',:'f4',:'m'),'PT409',null,'late reseal');
select pg_temp.op(:'et','buildFailed',:'f4');
insert into amux.app_environment_deployments(environment_id,status,source_ref,config_ref,created_at)
 values(:'ea','failed','secret','secret',now()-interval '1 day') returning id legacy \gset
select amux.environment_deployment_history(:'u',:'a',:'ea',1,null) history \gset
select ok(:'history'::jsonb#>>'{items,0,manifestDigest}' is null and :'history' not like '%secret%'
 and :'history'::jsonb#>>'{items,0,attemptId}'=:'legacy','legacy summary');
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'a','00000000-0000-0010-0000-000000000402','read');
\set reader '00000000-0000-0010-0000-000000000202'
select amux.environment_deployment_history(:'reader',:'a',:'et',1,null) page \gset
select :'page'::jsonb->>'nextCursor' cursor \gset
select amux.environment_deployment_history(:'reader',:'a',:'et',2,:'cursor') rest \gset
select ok(jsonb_array_length(:'rest'::jsonb->'items')=2 and :'rest'::jsonb->>'nextCursor' is null
 and :'rest' not like '%'||:'cursor'||'%' and :'rest' not like '%oss://%' and :'rest' not like '%config%'
 and exists(select from jsonb_array_elements(:'rest'::jsonb->'items') x where x->>'branch'='main' and x->>'artifactDigest'=:'digest'),'target-only safe pagination');
select throws_ok(format('select amux.environment_deployment_history(%L,%L,%L,1,%L)',:'reader',:'a',:'et',:'legacy'),'PT400',null,'foreign cursor');
select throws_ok(format('select amux.environment_deployment_history(%L,%L,%L,101,null)',:'reader',:'a',:'et'),'PT400',null,'bounded page');
insert into amux.app_environment_permissions values(:'a',:'et','00000000-0000-0010-0000-000000000402','none');
select throws_ok(format('select amux.environment_deployment_history(%L,%L,%L,1,%L)',:'reader',:'a',:'et',:'cursor'),'PT404',null,'revoked between pages');
select * from finish();
rollback;
