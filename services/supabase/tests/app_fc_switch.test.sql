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
 'repositoryId','gitea:internal:12','commitSha',repeat('a',40),'treeSha',repeat('d',40)) pin from amux.app_environments where id=:'et' \gset
select jsonb_build_object('source',:'pin'::jsonb,'buildInputDigest',:'digest','migrationDigest',:'digest',
 'declarationDigest',:'digest','configKeys','[]'::jsonb,'artifact',jsonb_build_object('kind','zip','digest',:'digest',
   'versionId','v1+/=','crc64','18446744073709551615','size',42)) m \gset
create function pg_temp.start(e uuid,pin jsonb,k text,revision text default 'abc') returns jsonb language sql as $$
 select amux.begin_fc_release('00000000-0000-0010-0000-000000000201',(pin->>'appId')::uuid,e,
   jsonb_build_object('kind','deploy','expectedRevision',pg_temp.op(e,'read')->>'revision','idempotencyKey',k,
   'token',k,'attemptId',gen_random_uuid(),'revision',revision,'gitCommitSha',pin->>'commitSha','sourcePin',pin))
$$;
create function pg_temp.upload(e uuid,f jsonb) returns void language plpgsql as $$
begin
 perform pg_temp.op(e,'upload',f||jsonb_build_object('gitCommitSha',repeat('a',40),'archiveAttemptId',f->>'attemptId'));
 perform pg_temp.op(e,'uploaded',f||jsonb_build_object('fc_function_name',(select code from amux.app_environments where id=e),'fc_region','cn-hangzhou'));
end $$;
create function pg_temp.seal(f jsonb,m jsonb,c text default null) returns jsonb language sql as $$
 select amux.seal_release('00000000-0000-0010-0000-000000000201',(f->>'appId')::uuid,(f->>'environmentId')::uuid,f,m,c)
$$;

select has_table('amux','app_environment_fc_switches','durable switch intent');
select pg_temp.start(:'et',:'pin','live',repeat('a',40)) f2 \gset
select jsonb_set(:'m','{artifact,locator}',to_jsonb('oss://sealed/app-releases/'||:'a'||'/'||
 (:'f2'::jsonb->>'attemptId')||'/'||repeat('9',64)||'/code.zip')) m \gset
select pg_temp.upload(:'et',:'f2');
select :'f2'::jsonb||jsonb_build_object('gitCommitSha',repeat('a',40),'revision',repeat('a',40),'requestHash',repeat('b',64)) claim \gset
select throws_ok(format('select pg_temp.op(%L,''claim'',%L)',:'et',:'claim'),'PT409','versioned_entry_required','cannot claim an unsealed pinned build');
select pg_temp.seal(:'f2',:'m') rid \gset
select code fname from amux.app_environments where id=:'et' \gset
select amux.pin_environment_address(:'et','123','cn-hangzhou',:'fname',null,(:'f2'::jsonb->>'generation')::bigint);
select throws_ok(format('select pg_temp.op(%L,''claim'',%L)',:'et',:'claim'),'PT409','versioned_entry_required','legacy claim blocked');
create function pg_temp.c(f jsonb,step text,body jsonb) returns jsonb language sql as $$
 select amux.fc_candidate('00000000-0000-0010-0000-000000000201',(f->>'appId')::uuid,(f->>'environmentId')::uuid,f,step,body)
$$;
create function pg_temp.sw(f jsonb,step text,body jsonb) returns jsonb language sql as $$
 select amux.fc_switch('00000000-0000-0010-0000-000000000201',(f->>'appId')::uuid,(f->>'environmentId')::uuid,f,step,body)
$$;
select jsonb_build_object('appId',:'a','environmentId',:'et','accountId','123','region','cn-hangzhou',
  'functionName',:'fname','functionId',null) target,
  jsonb_build_object('login','none','routingDigest',repeat('a',64),'minInstances',0) policy \gset
select :'claim'::jsonb||:'rid'::jsonb||jsonb_build_object('target',:'target'::jsonb,'artifact',:'m'::jsonb->'artifact','policy',:'policy'::jsonb) body \gset
insert into amux.app_secrets(app_id,app_environment_id,kind,ciphertext,encryption_version)
 values(:'a',:'et','cron_signing_key',gen_random_uuid()::text,2) returning id sid \gset
select ok(not has_function_privilege('authenticated','amux.fc_switch(uuid,uuid,uuid,jsonb,text,jsonb)','execute'),'no client switch');
select ok(has_function_privilege((select proowner from pg_proc where oid='amux.begin_fc_release(uuid,uuid,uuid,jsonb)'::regprocedure),
 'amux.begin_environment_release(uuid,uuid,uuid,jsonb)','execute'),'new owner can call existing release definer');
set local role service_role;
select throws_ok('delete from amux.fc_write_permits','42501',null,'no service bypass');
select is(pg_temp.c(:'f2','claim',:'body')#>'{fcCandidate,from}','null'::jsonb,'first release');
select throws_ok(format('select pg_temp.c(%L,''claim'',%L)',:'f2',:'body'),'PT409',null,'one claim');
select is(pg_temp.c(:'f2','latest',:'body')->>'state','write','one LATEST winner');
select is(pg_temp.c(:'f2','latest',:'body')->>'state','pending','restart stays locked');
select throws_ok(format('select pg_temp.c(%L,''latest'',%L)',:'f2',:'body'::jsonb||'{"requestHash":"a"}'),'PT409',null,'changed request');
select throws_ok(format('select pg_temp.op(%L,''finish'',%L)',:'et',:'claim'::jsonb||'{"status":"failed"}'),
 'PT409',null,'old writer cannot unlock deployment');
savepoint reject;
select lives_ok(format('select pg_temp.sw(%L,''not_written'',%L)',:'f2',:'claim'),'trusted pre-write rejection');
rollback to reject;
select jsonb_set(:'body','{target,functionId}','"fn"') bound \gset
select is(pg_temp.c(:'f2','reserve',:'bound')->>'state','reserved','publish winner');
select is(pg_temp.c(:'f2','reserve',:'bound')->>'state','pending','publish replay');
select throws_ok(format('select pg_temp.sw(%L,''not_written'',%L)',:'f2',:'claim'),'PT409',null,'post-write stays locked');
select is(pg_temp.c(:'f2','bound',:'bound'::jsonb||'{"versionId":"42"}')->>'state','bound','numeric version');
select jsonb_build_object('target',:'bound'::jsonb->'target','attemptId',:'f2'::jsonb->'attemptId','versionId','42',
 'configRef',null,'artifactDigest',:'digest','runtimeConfigMac',repeat('b',64),'desiredConfigMac',repeat('b',64),
 'database',null,'ledgerState','no_database','ledgerDigest',null,'keyVersion','v1',
 'secretRefs',jsonb_build_array(jsonb_build_object('kind','cron_signing_key','secretId',:'sid',
 'credentialRevision',1,'gatewayEnvironmentId',null,'revoked',false))) ev \gset
select is(pg_temp.c(:'f2','candidate',:'bound'::jsonb||jsonb_build_object('versionId','42','evidence',:'ev'::jsonb))->>'state',
 'candidate','capture evidence');
select is(pg_temp.c(:'f2','latest',:'body')->>'versionId','42','completed candidate replay');
select jsonb_build_object('requestHash',repeat('b',64),'from',null,'to','42','entry',:'policy'::jsonb||jsonb_build_object(
 'target',:'bound'::jsonb->'target','mode','first','versionId','42','checksum','18446744073709551615',
 'endpoint',null,'triggerId',null,'policyDigest',null)) intent \gset
select is(pg_temp.sw(:'f2','alias',:'intent')->>'phase','alias','alias reservation');
select throws_ok(format('select pg_temp.sw(%L,''alias'',%L)',:'f2',:'intent'),'PT409',null,'never repeat alias write');
select throws_ok(format('select pg_temp.sw(%L,''finish'',%L)',:'f2',:'intent'),'PT409',null,'no live before readback');
select is(pg_temp.sw(:'f2','create',:'intent')->>'phase','create','new trigger');
select jsonb_set(:'intent','{entry}',(:'intent'::jsonb->'entry')||jsonb_build_object('triggerId','http-fixture',
 'endpoint','https://fixture.cn-hangzhou-vpc.fcapp.run','policyDigest',repeat('a',64))) verified \gset
select throws_ok(format('select pg_temp.sw(%L,''verified'',%L)',:'f2',jsonb_set(:'verified','{entry,endpoint}','"https://public.example"')),
 'PT409',null,'public URL cannot become the managed endpoint');
select is(pg_temp.sw(:'f2','verified',:'verified')->>'phase','verified','readback');
select :'verified'::jsonb||jsonb_build_object(
 'deployment',jsonb_build_object('runtime','zip','fc_endpoint','https://fixture.cn-hangzhou-vpc.fcapp.run','fc_status','live','git_commit_sha',repeat('a',40)),
 'functionBinding',jsonb_build_object('name',:'fname','id','fn','triggerId','http-fixture','account','123','region','cn-hangzhou')) done \gset
select throws_ok(format('select pg_temp.sw(%L,''finish'',%L)',:'f2',jsonb_set(:'done','{functionBinding,id}','"changed"')),
 'PT409',null,'failed transaction does not commit');
select is(amux.environment_release_status(:'u',:'a',:'et')->>'state','deploying','still locked');
select pg_temp.sw(:'f2','finish',:'done') receipt \gset
select is(:'receipt'::jsonb->>'servingDeploymentId',:'f2'::jsonb->>'attemptId','live');
select is(pg_temp.sw(:'f2','finish',:'done'),:'receipt'::jsonb,'exact replay');
select throws_ok(format('select pg_temp.sw(%L,''finish'',%L)',:'f2',jsonb_set(:'done','{functionBinding,id}','"changed"')),
 '55000',null,'different completion is not an exact replay');
select is(pg_temp.op(:'et','replay',:'claim')->>'deploy_attempt_id',:'f2'::jsonb->>'attemptId','B2 replay');
select is(amux.read_fc_mode(:'a',:'et'),'stable','sticky mode');
savepoint legacy;
reset role;
-- Stand in for a verified pre-C1 serving deployment and LATEST trigger.
delete from amux.app_environment_fc_switches where environment_id=:'et';
delete from amux.app_environment_fc_versions where environment_id=:'et';
delete from amux.app_environment_fc_state where environment_id=:'et';
update amux.app_environment_bindings set evidence=evidence-'version' where environment_id=:'et' and purpose='trigger';
set local role service_role;
select amux.begin_fc_operation(:'u',:'a',:'et',:'bound'::jsonb->'target','adopt',repeat('b',64),:'f2'::jsonb->>'generation') adopt \gset
select jsonb_set(:'done','{entry,mode}','"adopt"') adoption \gset
select is(pg_temp.sw(:'adopt','publish',jsonb_set(:'adoption','{entry,versionId}','null'))->>'phase','publish','adoption publish intent');
select throws_ok(format('select pg_temp.sw(%L,''publish'',%L)',:'adopt',jsonb_set(:'adoption','{entry,versionId}','null')),'PT409',null,'adoption never republishes');
select is(pg_temp.sw(:'adopt','alias',:'adoption')->>'phase','alias','adoption pins version');
select is(pg_temp.sw(:'adopt','update',:'adoption')->>'phase','update','in place trigger');
select is(pg_temp.sw(:'adopt','verified',:'adoption')->>'phase','verified','adoption readback');
select is(pg_temp.sw(:'adopt','finish',:'adoption')->>'servingDeploymentId',:'f2'::jsonb->>'attemptId','reuse serving deployment');
rollback to legacy;
select pg_temp.start(:'et',:'pin','new',repeat('a',40)) f3 \gset
select throws_ok(format('select pg_temp.sw(%L,''finish'',%L)',:'f2',:'done'),'55000',null,'late generation');
reset role;
select is((select evidence->>'version' from amux.app_environment_bindings where environment_id=:'et' and purpose='trigger'),'stable','trigger evidence');
select pg_temp.upload(:'et',:'f3');
select jsonb_set(:'m','{artifact,locator}',to_jsonb('oss://sealed/app-releases/'||:'a'||'/'||
 (:'f3'::jsonb->>'attemptId')||'/'||repeat('9',64)||'/code.zip')) m3 \gset
select pg_temp.seal(:'f3',:'m3') rid3 \gset
select :'bound'::jsonb||:'rid3'::jsonb||jsonb_build_object('artifact',:'m3'::jsonb->'artifact') body3 \gset
select is(pg_temp.c(:'f3','claim',:'body3')#>>'{fcCandidate,from}','42','second release from serving');
select is(pg_temp.c(:'f3','latest',:'body3')->>'state','write','same SHA new deployment');
select is(pg_temp.c(:'f3','reserve',:'body3')->>'state','reserved','new version reservation');
select is(pg_temp.c(:'f3','bound',:'body3'::jsonb||'{"versionId":"43"}')->>'state','bound','new numeric version');
select is(pg_temp.c(:'f3','candidate',:'body3'::jsonb||jsonb_build_object('versionId','43','evidence',
 :'ev'::jsonb||jsonb_build_object('versionId','43','attemptId',:'f3'::jsonb->'attemptId')))->>'state','candidate','second evidence');
select :'done'::jsonb||jsonb_build_object('from','42','to','43','entry',(:'done'::jsonb->'entry')||'{"mode":"stable","versionId":"43"}') done3 \gset
savepoint drift;
update amux.app_environments set desired_config_ref='other' where id=:'et';
select throws_ok(format('select pg_temp.sw(%L,''alias'',%L)',:'f3',:'done3'),'PT409',null,'draft config drift');
rollback to drift;
select is(pg_temp.sw(:'f3','alias',:'done3')->>'phase','alias','alias-only publication');
select is(pg_temp.sw(:'f3','verified',:'done3')->>'phase','verified','independent readback');
select is(pg_temp.sw(:'f3','finish',:'done3')->>'to','43','second version');
set local role service_role;
select amux.read_fc_deployment(:'u',:'a',:'et',(:'f2'::jsonb->>'attemptId')::uuid) selected \gset
select is(:'selected'::jsonb->'evidence',:'ev'::jsonb,'read retained deployment evidence');
select is(:'selected'::jsonb->>'servingDeploymentId',:'f3'::jsonb->>'attemptId','fresh serving id');
select is(:'selected'::jsonb->>'servingVersionId','43','fresh alias expectation');
select throws_ok(format('select amux.read_fc_deployment(%L,%L,%L,%L)',:'u',:'a',:'ea',:'f2'::jsonb->>'attemptId'),'PT404',null,'sibling inaccessible');
reset role;
select amux.begin_fc_operation(:'u',:'a',:'et',:'bound'::jsonb->'target','rollback','rb',:'f3'::jsonb->>'generation') rb \gset
select :'done'::jsonb||jsonb_build_object('from','43','entry',(:'done'::jsonb->'entry')||'{"mode":"stable"}',
 'targetDeploymentId',:'f2'::jsonb->>'attemptId','evidence',:'ev'::jsonb) back \gset
select throws_ok(format('select pg_temp.sw(%L,''alias'',%L)',:'rb',:'back'::jsonb-'evidence'),'PT409',null,'no evidence no rollback');
select is(pg_temp.sw(:'rb','alias',:'back')->>'phase','alias','select retained version');
select is(pg_temp.sw(:'rb','verified',:'back')->>'phase','verified','stable restored');
select is(pg_temp.sw(:'rb','finish',:'back')->>'servingDeploymentId',:'f2'::jsonb->>'attemptId','rollback receipt');
select is((select generation::text from amux.app_environments where id=:'et'),:'rb'::jsonb->>'generation','no generation rewind');
select is((select latest_attempt_id::text from amux.app_environments where id=:'et'),:'f3'::jsonb->>'attemptId','preserve latest attempt');
select is((select current_deployment_id::text from amux.app_environments where id=:'et'),:'f2'::jsonb->>'attemptId','serving pointer');
select is((select evidence->>'stableVersionId' from amux.app_environment_bindings where environment_id=:'et' and purpose='trigger'),'42','numeric serving read after rollback');
select * from finish();
rollback;
