begin;
select no_plan();
\i fixtures/app_api_1b.sql
insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem) values
 (:'env',:'team',:'b',:'b'||'-v1',E'-----BEGIN PUBLIC KEY-----\nU1BLSQ==\n-----END PUBLIC KEY-----');
select ok(amux.app_api_internal_namespace_reserved(:'b'),'legacy key alone reserves internal paths');
\i fixtures/app_api_deploy.sql
select is(pg_temp.enroll('provider','import')#>>'{provider,attemptId}',:'attempt','import only the bound receipt');
\i fixtures/app_api_confirm.sql
select ok(pg_temp.confirm(:'attempt'),'verified imported provider is ready');
select amux.app_api_registry_put_route(:'admin',:'env',:'b',gen_random_uuid(),0,
 jsonb_build_object('method','GET','path','/internal/api/v1/items','callerAppIds',jsonb_build_array(:'a'),'enabled',true),
 'grant',null,:'teams')->>'state';
create temp table original as
 select sha256(convert_to(amux.app_api_stage_one_publisher_source(:'env',2147483647)::text,'UTF8')) fingerprint,
  id,secret_id,username,credential_revision from amux.app_api_callers where app_id=:'a';
select ok((select (amux.app_api_stage_one_publisher_source(:'env',2147483647)#>'{callers,0}') =
 jsonb_build_object('id',c.id,'environmentId',c.environment_id,'teamId',c.team_id,'appId',c.app_id,
 'username',c.username,'credentialRevision',c.credential_revision,'secretKind',c.secret_kind,
 'ciphertext',s.ciphertext,'attemptId',c.deployed_attempt_id)
 from amux.app_api_callers c join amux.app_secrets s on s.id=c.secret_id where c.app_id=:'a'),
 'V1 has exactly the historical wire fields');
insert into amux.app_environments(app_id,name) values(:'b','initial') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 values(:'b',:'eb','shadow','fixture');
insert into amux.app_environments(app_id,name) values(:'a','initial') returning id ea \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 values(:'a',:'ea','shadow','fixture');
select amux.backfill_app_secret_bindings();
select ok((select fingerprint=sha256(convert_to(amux.app_api_stage_one_publisher_source(:'env',2147483647)::text,'UTF8'))
  from original) and jsonb_array_length(amux.app_api_stage_one_publisher_source(:'env',2147483647)->'callers')=1,
 'V1 backfill retains exact publisher source SHA');
select ok(has_function_privilege('service_role','amux.app_api_ensure_caller_v2(uuid,uuid,uuid,text,uuid,text)','execute')
 and not has_function_privilege('authenticated','amux.app_api_ensure_caller_v2(uuid,uuid,uuid,text,uuid,text)','execute')
 and not has_function_privilege('anon','amux.app_api_ensure_caller_v2(uuid,uuid,uuid,text,uuid,text)','execute'),
 'V2 issuance is service-only');
-- Emulate the separate manual gate within this rolled back fixture only.
alter table amux.app_secrets disable trigger bind_legacy_app_secret;
update amux.app_secret_mode set enabled=true;
insert into amux.app_api_environments(id,name) values(gen_random_uuid(),'second') returning id gateway \gset
select throws_ok(format('select amux.app_api_ensure_caller(%L,%L,''k'',null)',:'env',:'a'),
 '23514','legacy_caller_disabled','legacy RPC fenced');
select throws_ok(format('select amux.app_api_ensure_caller_v2(%L,%L,%L,''k'',gen_random_uuid(),gen_random_uuid()::text)',:'env',:'a',:'gateway'),
 '23514','caller_environment_mismatch','gateway does not identify an app environment');
select gen_random_uuid() outsider \gset
select throws_ok(format('select amux.app_api_enroll_role(%L,%L,%L,%L,''caller'',''denied'',%L)',
 :'env',:'b',:'outsider',:'teams',candidate),'PT403',null,'deny before inspecting candidate')
 from (values (null::text), ('v2:'||jsonb_build_object('appEnvironmentId',:'eb',
   'secretId',gen_random_uuid(),'ciphertext',gen_random_uuid())::text)) candidates(candidate);
select throws_ok($$ select pg_temp.enroll('caller','missing',null) $$,
 '23514','legacy_caller_disabled','missing manual candidate never issues a V1 secret after cutover');
select ok(not exists(select from amux.app_api_callers where app_id=:'b')
 and not exists(select from amux.app_secrets where app_id=:'b'),
 'rejected enrollment leaves no caller or secret');
select gen_random_uuid() enrolled_sid \gset
set local role service_role;
select is(pg_temp.enroll('caller','v2-enroll','v2:'||jsonb_build_object(
 'secretId',:'enrolled_sid','appEnvironmentId',:'eb','ciphertext',gen_random_uuid())::text)#>>'{caller,state}',
 'waiting_deploy','service enrollment accepts the scoped candidate');
select is(amux.app_api_default_deploy_enrollment(:'env',:'b')#>>'{caller,secretId}',:'enrolled_sid',
 'default deployment uses the issued V2 secret');
select id reused from amux.app_api_ensure_caller_v2(:'env',:'a',:'ea','k',gen_random_uuid(),gen_random_uuid()::text) \gset
select gen_random_uuid() sid \gset
select id issued from amux.app_api_ensure_caller_v2(:'gateway',:'a',:'ea','k',:'sid',gen_random_uuid()::text) \gset
select id retried from amux.app_api_ensure_caller_v2(:'gateway',:'a',:'ea','k',gen_random_uuid(),gen_random_uuid()::text) \gset
reset role;
select ok((select c.id=:'reused' and c.secret_id=o.secret_id and c.username=o.username and c.credential_revision=o.credential_revision
 from original o join amux.app_api_callers c using(id)) and
 (select fingerprint=sha256(convert_to(amux.app_api_stage_one_publisher_source(:'env',2147483647)::text,'UTF8')) from original),
 'V2 mode reuses original V1 identity and SHA');
select ok(:'issued'=:'retried' and :'issued'<>:'reused' and
 (select secret_id=:'sid' and app_environment_id=:'ea' from amux.app_api_callers where id=:'issued') and
 (select encryption_version=2 from amux.app_secrets where id=:'sid'),'second gateway has one scoped identity');
select is(amux.app_api_stage_one_deploy_enrollment(:'gateway',:'a')#>>'{caller,secretId}',:'sid','deployment uses exact scoped reference');
select throws_ok(format('select amux.app_api_bound_secret(jsonb_populate_record(c,jsonb_build_object(''secret_id'',%L::uuid)))
 from amux.app_api_callers c where id=%L',:'sid',:'reused'),
 '23514','caller_secret_mismatch','wrong gateway reference cannot fall back to kind');
select throws_ok(format('select amux.app_api_bound_secret(jsonb_populate_record(c,jsonb_build_object(''secret_id'',null)))
 from amux.app_api_callers c where id=%L',:'reused'),
 '23514','caller_secret_mismatch','missing ID after gate cannot fall back to kind');
-- Finalize the second gateway using the actual enrollment and persisted hash.
insert into receipt_test_attempts
 select 'v2',pg_temp.stage_start(:'a',x.id,'v2-token'),x.id,'v2-token'
 from (select gen_random_uuid() id) x;
create function pg_temp.finish_v2(gateway uuid,app uuid,actor uuid,patch jsonb) returns jsonb
language sql as $$
 select amux.app_api_stage_one_finalize_deploy(gateway,app,actor,t.operation,t.token,'receipt-a',t.attempt,
  'sha256:'||repeat('c',64),
  jsonb_build_object('id',c.id,'revision',c.credential_revision,'secretId',s.id,
    'appEnvironmentId',s.app_environment_id,'encryptionVersion',s.encryption_version,
    'ciphertextHash',encode(sha256(convert_to(s.ciphertext,'UTF8')),'hex'))||patch,null,
  jsonb_build_object('functionId','provider-a','deployMarker',md5(t.label),
    'artifactKind','fc-zip-checksum','artifactIdentity','1234567890'),
  jsonb_build_object('fc_endpoint','https://fixture.invalid','runtime','node','uses_app_code_domain',false,'start_spec','{}'::jsonb,
    'env_deployed_at',now(),'deployed_revision','sha256:'||repeat('c',64),'deployed_auth_mode','none','deployed_type','static_web'))
 from receipt_test_attempts t cross join amux.app_api_callers c join amux.app_secrets s on s.id=c.secret_id
 where t.label='v2' and c.app_id=app and c.environment_id=gateway
$$;
select throws_ok(format('select pg_temp.finish_v2(%L,%L,%L,%L)',:'gateway',:'a',:'admin',patch),
 'PT409','app_api_deployment_caller_mismatch','reject altered '||jsonb_object_keys(patch))
 from (values (jsonb_build_object('secretId',gen_random_uuid())),
              (jsonb_build_object('appEnvironmentId',gen_random_uuid())),
              (jsonb_build_object('encryptionVersion',1))) cases(patch);
select ok((select fc_status='deploying' and deploy_token='v2-token' from amux.apps where id=:'a')
 and (select deployed_attempt_id is null from amux.app_api_callers where id=:'issued')
 and not exists(select from amux.app_api_stage_one_deploy_receipts where environment_id=:'gateway'),
 'all invalid receipts leave deployment in flight without ACK or committed receipt');
select is(pg_temp.finish_v2(:'gateway',:'a',:'admin','{}')->>'fc_status','live','matching V2 receipt finalizes');
select ok(exists(select from amux.app_api_stage_one_deploy_receipts d join amux.app_api_callers c
 on c.id=d.caller_id and c.deployed_attempt_id=d.attempt_id where c.id=:'issued' and d.environment_id=:'gateway'),
 'V2 ACK and receipt commit together');
update amux.app_secrets set revoked_at=now() where id=:'sid';
select throws_ok(format('select amux.app_api_stage_one_deploy_enrollment(%L,%L)',:'gateway',:'a'),
 '23514','caller_secret_mismatch','revoked credentials block deployment');
select * from finish();
rollback;
