begin;
select no_plan();
-- The normal installation must produce exactly the definition accepted by
-- the split-owner migration. A changed body or function option needs review.
select is(encode(sha256(convert_to(pg_get_functiondef('amux.app_environment_audit(uuid)'::regprocedure),
  'UTF8')),'hex'),'ac9f0a9cd05d846434f73ecfc37068981a1db0993c1408da8b9c75de8a855b07',
  'B2 audit signature, body, security and settings match the preinstallation contract');
select ok(has_function_privilege('service_role','amux.app_environment_audit(uuid)','execute')
  and not has_function_privilege('anon','amux.app_environment_audit(uuid)','execute')
  and not has_function_privilege('authenticated','amux.app_environment_audit(uuid)','execute'),
  'audit remains callable by the service but not public clients');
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
select has_table('amux','app_releases','immutable releases');
select ok(not has_table_privilege('service_role','amux.app_releases','insert'),'no direct inserts');
select ok(not has_column_privilege('service_role','amux.app_environment_deployments','release_id','INSERT,UPDATE')
  and has_column_privilege('service_role','amux.app_environment_deployments','source_ref','UPDATE'),'RPC-only release linking preserves legacy writes');
select ok(not has_function_privilege('authenticated','amux.seal_release(uuid,uuid,uuid,jsonb,jsonb,text)','execute'),'private RPC');
insert into amux.app_environment_deployments(environment_id,status,source_ref) values(:'eb','failed','legacy');
select is((select release_id from amux.app_environment_deployments where environment_id=:'eb'),null,'no synthetic release');
select amux.app_environment_audit(:'b')->>'targetRevision' current_digest \gset
savepoint legacy;
alter table amux.app_environment_deployments drop column release_id;
select amux.app_environment_audit(:'b')->>'targetRevision' legacy_digest \gset
rollback to legacy;
select is(:'current_digest'::text,:'legacy_digest'::text,'unchanged legacy receipt hash');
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
select throws_ok(format('select pg_temp.seal(%L,%L)',:'f',:'m'),'PT409',null,'reserved is too early');
select jsonb_set(:'m','{artifact,locator}',to_jsonb('oss://sealed/app-releases/'||:'a'||'/'||
 (:'f'::jsonb->>'attemptId')||'/'||repeat('9',64)||'/code.zip')) m \gset
select pg_temp.upload(:'et',:'f');
select is(pg_temp.op(:'et','read')->'snapshot'->'sourcePin',:'pin'::jsonb,'upload preserves pin');
select throws_ok(format('select pg_temp.seal(%L,%L)',:'f'::jsonb||'{"generation":"999"}',:'m'),'55000',null,'stale generation');
select throws_ok(format('select pg_temp.seal(%L,%L)',:'f',jsonb_set(:'m','{source,treeSha}',to_jsonb(repeat('e',40)))),'PT409',null,'tree mismatch');
select throws_ok(format('select pg_temp.seal(%L,%L,%L)',:'f',:'m','fake'),'PT409',null,'stale configuration');
select throws_ok(format('select pg_temp.seal(%L,%L)',:'f',:'m'::jsonb||'{"password":"example"}'),'PT400',null,'no extra fields');
select throws_ok(format('select amux.seal_release(%L,%L,%L,%L,%L,null)',
 '00000000-0000-0010-0000-000000000202',:'a',:'et',:'f',:'m'),null,null,'foreign actor cannot seal');
select throws_ok(format('select pg_temp.seal(%L,%L)',:'f',jsonb_set(:'m','{artifact}',(:'m'::jsonb->'artifact')||patch)),
 'PT400',null,'invalid ZIP metadata '||patch::text)
 from jsonb_array_elements('[{"locator":"sealed/a.zip"},{"versionId":null},{"versionId":"null"},{"versionId":""},
  {"versionId":"a b"},{"versionId":"非"},{"versionId":4},{"size":0},{"size":1.5},{"size":9007199254740992},{"size":"1"},{"crc64":1},
  {"crc64":"18446744073709551616"},{"crc64":"-1"},{"extra":true}]') patch;
create function pg_temp.binding(f jsonb,recovery jsonb default null) returns jsonb language sql as $$
 select amux.release_archive_binding('00000000-0000-0010-0000-000000000201',(f->>'appId')::uuid,(f->>'environmentId')::uuid,f,recovery)
$$;
select is(pg_temp.binding(:'f'),'{"artifact":null}'::jsonb,'unsealed attempt');
select throws_ok(format('select pg_temp.seal(%L,%L)',:'f',jsonb_set(:'m','{artifact,versionId}',to_jsonb(repeat('a',1025)))),
 'PT400',null,'oversize version');
select throws_ok(format('select pg_temp.seal(%L,%L)',:'f',jsonb_set(:'m','{artifact,locator}',
 to_jsonb(replace(:'m'::jsonb#>>'{artifact,locator}',:'f'::jsonb->>'attemptId',gen_random_uuid()::text)))),
 'PT409',null,'new manifest cannot use another attempt');
savepoint container;
select pg_temp.seal(:'f',jsonb_set(:'m','{artifact}',jsonb_build_object('kind','container','digest',:'digest',
 'locator','registry.invalid/test@'||:'digest')));
select is(pg_temp.binding(:'f'),'{"artifact":null}'::jsonb,'containers have no ZIP');
rollback to container;
select pg_temp.seal(:'f',:'m') rid \gset
select jsonb_build_object('artifact',:'m'::jsonb->'artifact') original,
 jsonb_set(:'m'::jsonb->'artifact','{locator}',to_jsonb(replace(:'m'::jsonb#>>'{artifact,locator}',repeat('9',64),repeat('8',64))))
 || '{"versionId":"v2"}' recovery \gset
select is(pg_temp.binding(:'f'),:'original'::jsonb,'sealed original');
select throws_ok(format('select pg_temp.binding(%L)',:'f'::jsonb||'{"generation":"999"}'),'55000',null,'stale read');
select throws_ok(format('select pg_temp.binding(%L,%L)',:'f',:'recovery'::jsonb||patch),
 'PT409',null,'invalid recovery '||patch::text)
 from jsonb_array_elements('[{"size":43},{"crc64":"0"},{"versionId":"v1+/="},{"digest":"other"}]') patch;
select throws_ok(format('select pg_temp.binding(%L,%L)',:'f',(:'m'::jsonb->'artifact')||'{"versionId":"v2"}'),'PT409',null,'same key');
select throws_ok(format('select amux.release_archive_binding(%L,%L,%L,%L,%L)',
 '00000000-0000-0010-0000-000000000202',:'a',:'et',:'f',:'recovery'),null,null,'foreign actor cannot recover');
select throws_ok(format('select pg_temp.binding(%L,%L)',:'f',replace(:'recovery','oss://sealed/','oss://different/')),
 'PT409',null,'different bucket');
select throws_ok(format('select pg_temp.binding(%L,%L)',:'f',replace(:'recovery',:'f'::jsonb->>'attemptId',gen_random_uuid()::text)),
 'PT409',null,'different attempt');
savepoint claimed;
insert into amux.app_release_reclaim_claims(release_id,app_id,locator,version_id,artifact_digest)
 values(gen_random_uuid(),:'a',:'recovery'::jsonb->>'locator','previous',:'digest');
select throws_ok(format('select pg_temp.binding(%L,%L)',:'f',:'recovery'),'PT409',null,'claimed sibling blocked');
rollback to claimed;
insert into amux.app_releases(app_id,manifest_digest,manifest)
 values(:'a','legacy',jsonb_set(:'m','{artifact}',:'recovery'));
select throws_ok(format('select pg_temp.binding(%L,%L)',:'f',:'recovery'),'PT409',null,'existing release alias blocked');
rollback to claimed;
select is(pg_temp.binding(:'f',:'recovery'),:'original'::jsonb,'recovery keeps original');
select throws_ok(format('insert into amux.app_releases(app_id,manifest_digest,manifest) values(%L,''legacy'',%L)',
 :'a',jsonb_set(:'m','{artifact}',:'recovery')),'PT409',null,'recovery cannot be reused as a primary');
select throws_ok('update amux.app_release_archive_recoveries set artifact=''{}''','PT409',null,'immutable recovery');
select is(pg_temp.binding(:'f',:'recovery'),:'original'::jsonb,'idempotent recovery');
select throws_ok(format('select pg_temp.binding(%L,%L)',:'f',:'recovery'::jsonb||'{"versionId":"v3"}'),'PT409',null,'no version replacement');
select is((select count(*) from amux.app_release_archive_recoveries),1::bigint,'one recovery');
select ok(not has_table_privilege('service_role','amux.app_release_archive_recoveries','SELECT,INSERT,UPDATE,DELETE')
 and not has_function_privilege('authenticated','amux.release_archive_binding(uuid,uuid,uuid,jsonb,jsonb)','execute'),'private audit');
select is(pg_temp.seal(:'f',:'m'),:'rid'::jsonb,'retry same attempt');
select is((select current_deployment_id from amux.app_environments where id=:'et'),null,'no publication');
select throws_ok(format('select pg_temp.seal(%L,%L)',:'f',jsonb_set(:'m','{artifact,locator}',to_jsonb(replace(:'m'::jsonb#>>'{artifact,locator}',repeat('9',64),repeat('8',64))))),'PT409',null,'no replacement');
select throws_ok(format('select pg_temp.seal(%L,%L)',:'f',jsonb_set(:'m','{buildInputDigest}',to_jsonb('sha256:'||repeat('e',64)))),'PT409',null,'no changed build');
select throws_ok(format('update amux.app_environment_deployments set environment_id=%L where release_id is not null',:'eb'),'PT409',null,'no cross app move');
select throws_ok(format('update amux.app_environment_deployments set release_id=%L,git_sha=%L,artifact_digest=%L where environment_id=%L',
 :'rid'::jsonb->>'releaseId',repeat('a',40),:'digest',:'eb'),'PT409',null,'cross-app reference blocked with matching proof');
insert into amux.app_environment_deployments(environment_id,status,source_ref) values(:'ea','failed','legacy');
select throws_ok(format('update amux.app_environment_deployments set release_id=%L,git_sha=%L,artifact_digest=%L where environment_id=%L',
 :'rid'::jsonb->>'releaseId',repeat('a',40),:'digest',:'ea'),'PT409',null,'cannot backfill legacy history even within same app');
select throws_ok('update amux.app_releases set manifest=''{}''','PT409',null,'immutable');
select pg_temp.op(:'et','buildFailed',:'f');
select throws_ok(format('select pg_temp.binding(%L)',:'f'),'55000',null,'closed attempt cannot read');
savepoint recovered;
update amux.app_release_references set retain_until=now();
select is(amux.claim_release_reclaim(:'a',(:'rid'::jsonb->>'releaseId')::uuid),false,'recovery prevents original-only cleanup');
rollback to recovered;
select is((select artifact_digest from amux.app_environment_deployments where environment_id=:'et'),:'digest','failure keeps proof');
select pg_temp.start(:'et',:'pin','b',:'digest') f2 \gset
select pg_temp.upload(:'et',:'f2');
select is(pg_temp.seal(:'f2',:'m'),:'rid'::jsonb,'new attempt same object');
select is((select count(*) from amux.app_releases),1::bigint,'one release');
savepoint success;
select amux.pin_environment_address(:'et','123','cn-hangzhou','fixture',null,(:'f2'::jsonb->>'generation')::bigint);
select :'f2'::jsonb||jsonb_build_object('gitCommitSha',repeat('a',40),'revision',:'digest','requestHash',repeat('b',64)) claim \gset
select pg_temp.op(:'et','claim',:'claim');
select pg_temp.op(:'et','finish',:'claim'::jsonb||jsonb_build_object('status','succeeded',
 'deployment',jsonb_build_object('runtime','zip','fc_endpoint','https://fixture.invalid','fc_status','live','git_commit_sha',repeat('a',40)),
 'functionBinding','{"name":"fixture","id":"fixture","triggerId":"http-fixture","account":"123","region":"cn-hangzhou"}'::jsonb));
select exists(select from amux.app_environments e join amux.app_environment_deployments d on d.id=e.current_deployment_id
 where e.id=:'et' and d.artifact_digest=:'digest' and d.release_id=(:'rid'::jsonb->>'releaseId')::uuid) success \gset
rollback to success;
select ok(:'success'::boolean,'matching digest revision completes B1 finish');
select pg_temp.op(:'et','put','{"key":"COLOR","value":"red","is_secret":false}');
select throws_ok(format('select pg_temp.op(%L,''claim'',%L)',:'et',:'f2'::jsonb||jsonb_build_object('gitCommitSha',repeat('a',40),
 'revision',:'digest','requestHash',repeat('b',64))),'PT409',null,'config changed after seal');
select pg_temp.op(:'et','buildFailed',:'f2');
select pg_temp.start(:'et',:'pin','c') f3 \gset
select pg_temp.upload(:'et',:'f3');
select pg_temp.op(:'et','read')->'snapshot'->>'configRevision' cfg \gset
select is(pg_temp.seal(:'f3',:'m',:'cfg'),:'rid'::jsonb,'configuration does not change artifact identity');
select is((select config_ref from amux.app_environment_deployments where id=(:'f3'::jsonb->>'attemptId')::uuid),:'cfg','trusted config revision on deployment');
select pg_temp.op(:'et','buildFailed',:'f3');
select pg_temp.start(:'et',:'pin','mismatch',:'digest') bad \gset
select pg_temp.upload(:'et',:'bad');
select jsonb_set(:'m','{artifact,digest}',to_jsonb('sha256:'||repeat('c',64))) changed \gset
select throws_ok(format('select pg_temp.seal(%L,%L,%L)',:'bad',:'changed',:'cfg'),'PT409','release_conflict','reject conflicting digest before sealing');
select is((select count(*) from amux.app_releases),1::bigint,'digest conflict creates no release');
select lives_ok(format('select pg_temp.op(%L,''buildFailed'',%L)',:'et',:'bad'),'digest conflict permits buildFailed');
select ok(exists(select from amux.app_environment_deployments d join amux.app_environment_operations o on o.attempt_id=d.id
 where d.id=(:'bad'::jsonb->>'attemptId')::uuid and d.release_id is null and d.status='failed'
 and o.state='failed' and o.finished_at is not null),'rejected attempt ends without a release or outstanding operation');
select * from finish();
rollback;
