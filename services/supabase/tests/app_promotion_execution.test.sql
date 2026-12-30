begin;
select no_plan();
select ok(not has_function_privilege('authenticated','amux.app_promotion_execution(text,jsonb)','execute')
 and not has_function_privilege('anon','amux.app_promotion_execution(text,jsonb)','execute')
 and has_function_privilege('service_role','amux.app_promotion_execution(text,jsonb)','execute'),'service only');
\i fixtures/app_promotion.psql
select gen_random_uuid() daemon,gen_random_uuid() bot,gen_random_uuid() sid,gen_random_uuid() sid2 \gset
insert into auth.users(id,email,aud,role,instance_id) values
 (:'daemon','c2@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values(:'bot',:'team','agent',:'daemon','Agent');
\set owner '00000000-0000-0010-0000-000000000401'
insert into amux.agents(id,owner_member_id,status,device_id,visibility,use_policy)
 values(:'bot',:'owner','active','device','team','restricted');
insert into amux.agent_member_access(agent_id,member_id,permission_level,granted_by_member_id)
 values(:'bot',:'reviewer','prompt',:'owner');
insert into amux.app_forge_repos(app_id,remote_url,auth_kind) values(:'a','https://fixture.invalid/repo.git','gitea_deploy_key');
\set promotion_inputs true
\i fixtures/app_promotion_release.psql
select amux.app_change_request('policy',:'base'::jsonb||:'policy'::jsonb);
select amux.app_change_request('submit',:'submit') req \gset
select :'base'::jsonb||jsonb_build_object('requestId',:'req'::jsonb->>'id') ref \gset
select amux.app_change_request('pin',:'ref'::jsonb||jsonb_build_object('targetSha',repeat('a',40)));
select amux.app_change_request('attach',:'ref'::jsonb||jsonb_build_object('forgeProof',jsonb_build_object(
 'requestId',:'req'::jsonb->>'id','repositoryId','gitea:fixture:12','sourceBranch','main','targetBranch','main',
 'sourceSha',repeat('a',40),'targetSha',repeat('a',40),'expectedTreeSha',repeat('d',40),
 'prNumber',null,'mergeSha',null,'state','contained')));
insert into amux.sessions(id,team_id,created_by_actor_id,primary_agent_id,mode,title,app_id)
 select id,:'team',:'reviewer',:'bot','solo','Promotion',:'a' from unnest(array[:'sid'::uuid,:'sid2'::uuid]) id;
insert into amux.session_participants(session_id,actor_id)
 select s,a from unnest(array[:'sid'::uuid,:'sid2'::uuid]) s cross join unnest(array[:'reviewer'::uuid,:'bot'::uuid]) a;
select :'ref'::jsonb||jsonb_build_object('userId',:'reader','agentId',:'bot','sessionId',:'sid',
 'deviceId','device','hostGenerationId','host','executionId',gen_random_uuid()) issue \gset
select throws_ok(format('select amux.app_promotion_session(''issue'',%L)',:'issue'),'PT409',null,'pending');
select amux.app_change_request('decide',:'ref'::jsonb||jsonb_build_object('userId',:'reader','decision','approve'));
set local role service_role;
select amux.app_promotion_session('issue',:'issue') grant1 \gset
select :'issue'::jsonb||jsonb_build_object('userId',:'daemon') verify \gset
select ok(not has_table_privilege('service_role','amux.app_release_inputs','select,insert,update,delete')
 and not has_function_privilege('authenticated','amux.seal_release_inputs(uuid,uuid,uuid,jsonb,jsonb,text,text,text)','execute')
 and has_function_privilege('service_role','amux.seal_release_inputs(uuid,uuid,uuid,jsonb,jsonb,text,text,text)','execute'),
 'inputs behind private RPC');
savepoint absent;
reset role;
update amux.app_environment_runtime set projection=projection||'{"fc_endpoint":"https://legacy.invalid"}'
 where environment_id=:'ea';
select throws_ok(format('select amux.app_promotion_execution(''claim'',%L)',:'verify'),
 'PT409','promotion_target_unavailable','no implicit legacy adoption before merge');
rollback to absent;
reset role;
delete from amux.app_release_inputs where release_id=:'rid';
select throws_ok(format('select amux.app_promotion_execution(''claim'',%L)',:'verify'),
 'PT409','release_inputs_unavailable','no implicit rebuild for historical releases');
rollback to absent;
select throws_ok(format('select amux.app_promotion_execution(''claim'',%L)',:'issue'),
 'PT403',null,'human cannot impersonate the agent');
select throws_ok(format('select amux.app_promotion_execution(''failed'',%L)',:'verify'),
 'PT409',null,'unclaimed preflight cannot finish');
-- An expired identity grant can precede the trusted review (including old
-- rows without a merge marker). Only a fresh assignment can run afterward.
savepoint expired_identity;
reset role;
update amux.app_change_executions set started_at=clock_timestamp()-interval '61 seconds',
 expires_at=clock_timestamp()-interval '1 second' where id=(:'issue'::jsonb->>'executionId')::uuid;
set local role service_role;
select :'issue'::jsonb||jsonb_build_object('executionId',gen_random_uuid()) second_issue \gset
select amux.app_promotion_session('issue',:'second_issue') second_grant \gset
select :'second_issue'::jsonb||jsonb_build_object('userId',:'daemon') second_verify \gset
select amux.app_promotion_execution('claim',:'second_verify') second_claim \gset
select is(amux.app_promotion_execution('review',:'second_verify')->>'state','ready','pre-merge review can be reassigned');
select throws_ok(format('select amux.app_promotion_execution(''claim'',%L)',:'second_verify'),
 'PT403',null,'closed assignment cannot run again');
select throws_ok(format('select amux.app_promotion_session(''issue'',%L)',:'second_issue'::jsonb||
 jsonb_build_object('executionId',gen_random_uuid())),'PT409','session_conflict','review session cannot be reused');
reset role;
select ok(not has_function_privilege('service_role','amux.promotion_review_retryable(amux.app_change_requests)','execute')
 and not has_function_privilege('authenticated','amux.promotion_review_retryable(amux.app_change_requests)','execute'),
 'no API access to recovery predicate');
select ok((select count(*)=2 and bool_and(ended_at is not null and merge_receipt is null and merge_authorized_at is null
 and case when attempt=1 then identity_only and error_code is null else not identity_only and error_code='review' end)
 from amux.app_change_executions where request_id=(:'req'::jsonb->>'id')::uuid),'both audit rows retained');
savepoint historical;
update amux.app_change_requests set state='incomplete' where id=(:'req'::jsonb->>'id')::uuid;
create function pg_temp.retryable() returns boolean language sql as $$
 select coalesce(bool_or(amux.promotion_review_retryable(r)),false) from amux.app_change_requests r where state='incomplete'
$$;
select ok(pg_temp.retryable(),'legacy expired identity followed by review is recoverable');
savepoint history;
update amux.app_change_executions set ended_at=null where attempt=1;
select ok(not pg_temp.retryable(),'no unfinished identity');
rollback to history;
update amux.app_change_executions set error_code='unknown' where attempt=1;
select ok(not pg_temp.retryable(),'no ambiguous identity outcome');
rollback to history;
update amux.app_change_executions set receipt_ids=array[id] where attempt=1;
select ok(not pg_temp.retryable(),'no earlier receipt');
rollback to history;
update amux.app_change_executions set merge_receipt='{}' where attempt=2;
select ok(not pg_temp.retryable(),'no merged attempt');
rollback to history;
update amux.app_change_executions set error_code='hold' where attempt=2;
select ok(not pg_temp.retryable(),'hold stays incomplete');
update amux.app_change_executions set error_code='failed' where attempt=2;
select ok(not pg_temp.retryable(),'failed stays incomplete');
update amux.app_change_executions set error_code=null where attempt=2;
select ok(not pg_temp.retryable(),'unknown stays incomplete');
rollback to history;
update amux.app_change_executions set id=(:'f2'::jsonb->>'attemptId')::uuid where attempt=2;
select ok(not pg_temp.retryable(),'an operation or deployment for this execution blocks recovery');
rollback to history;
update amux.app_change_requests set target_sha=repeat('b',40);
select ok(not pg_temp.retryable(),'forge pin drift stays incomplete');
rollback to history;
update amux.app_change_requests set decision=null;
select ok(not pg_temp.retryable(),'approval required');
rollback to history;
update amux.app_change_requests set expires_at=clock_timestamp();
select ok(not pg_temp.retryable(),'expired approval stays incomplete');
rollback to history;
delete from amux.app_environment_permissions where member_id=:'reviewer';
select ok(not pg_temp.retryable(),'revoked target admin stays incomplete');
rollback to history;
rollback to historical;
set local role service_role;
select :'issue'::jsonb||jsonb_build_object('executionId',gen_random_uuid(),'sessionId',:'sid2') retry_issue \gset
select amux.app_promotion_session('issue',:'retry_issue') retry_grant \gset
select is(amux.app_promotion_execution('claim',:'retry_issue'::jsonb||jsonb_build_object('userId',:'daemon'))
 #>>'{request,state}','running','fresh delegation checks original approval again');
rollback to expired_identity;
select amux.app_promotion_execution('claim',:'verify') result \gset
select is(:'result'::jsonb->>'userId',:'reader','delegating target admin');
select is(:'result'::jsonb->>'authority','approver','approval authority preserved');
select is(:'result'::jsonb->'manifest',:'m'::jsonb,'pinned manifest');
select is(:'result'::jsonb->'declaration',:'declaration'::jsonb,'original declaration');
select is(:'result'::jsonb->'migrations',:'migrations'::jsonb,'original migrations');
select is(:'result'::jsonb#>>'{request,state}','running','atomic claim');
select throws_ok(format('select amux.app_promotion_execution(''claim'',%L)',:'verify'),
 'PT403',null,'one shot');
select throws_ok(format('select amux.app_promotion_execution(''failed'',%L)',:'verify'::jsonb||'{"deviceId":"other"}'),
 'PT403',null,'receipt identity mismatch');
select is(amux.app_promotion_execution('before_merge',:'verify'),'{"allowed":true}'::jsonb,'pre-merge revalidation');
savepoint before_merge;
select throws_ok(format('select amux.app_promotion_execution(''before_merge'',%L)',:'verify'),
 'PT409','execution_conflict','only one merge authorization');
select is(amux.app_promotion_execution('review',:'verify')->>'state','incomplete','review after merge authorization stays closed');
reset role;
select ok(exists(select from amux.app_change_executions where id=(:'verify'::jsonb->>'executionId')::uuid
 and merge_authorized_at is not null and error_code='hold'),'record ambiguous merge as hold');
rollback to before_merge;
reset role;
delete from amux.agent_member_access where agent_id=:'bot' and member_id=:'reviewer';
select throws_ok(format('select amux.app_promotion_execution(''before_merge'',%L)',:'verify'),
 'PT403',null,'agent access revoked during forge checks');
rollback to before_merge;
select :'verify'::jsonb||jsonb_build_object('forgeProof',:'result'::jsonb#>'{request,forgeProof}') merged \gset
select throws_ok(format('select amux.app_promotion_execution(''merged'',%L)',
 jsonb_set(:'merged','{forgeProof,sourceSha}',to_jsonb(repeat('e',40)))),'PT409',null,'wrong source');
select is(amux.app_promotion_execution('merged',:'merged')->>'state','running','contained receipt');
select throws_ok(format('select amux.app_promotion_execution(''before_merge'',%L)',:'verify'),
 'PT409',null,'no repeated merge authorization');
select throws_ok(format('select amux.app_promotion_execution(''merged'',%L)',:'merged'),
 'PT409',null,'no repeated merge');
select throws_ok(format('select amux.app_promotion_execution(''released'',%L)',
 :'verify'::jsonb||jsonb_build_object('attemptId',:'verify'::jsonb->'executionId')),
 'PT409','deployment_unverified','no serving evidence');
savepoint terminal;
select is(amux.app_promotion_execution('failed',:'verify')->>'state','incomplete','failed');
rollback to terminal;
select is(amux.app_promotion_execution('review',:'verify')->>'state','incomplete','review');
rollback to terminal;
select is(amux.app_promotion_execution('hold',:'verify')->>'state','incomplete','unknown provider outcome');
select throws_ok(format('select amux.app_promotion_execution(''claim'',%L)',:'verify'),'PT403',null,'no retry after hold');
select throws_ok(format('select amux.app_promotion_session(''issue'',%L)',:'issue'::jsonb||
 jsonb_build_object('executionId',gen_random_uuid(),'sessionId',:'sid2')),'PT409',null,'no fresh delegation after hold');
reset role;
select ok(exists(select from amux.app_release_references where release_id=:'rid' and kind='approval'),'release retained');

rollback to terminal;
select :'result'::jsonb#>>'{projection,fc_function_name}' fname \gset
select :'verify'::jsonb||jsonb_build_object('fcRegion','cn-hangzhou','fcFunctionName',:'fname',
 'revision',repeat('a',40),'token',gen_random_uuid()) prep \gset
select throws_ok(format('select amux.prepare_promotion(%L)',:'prep'::jsonb||'{"revision":"wrong"}'),
 'PT409',null,'source pin cannot be changed');
select amux.prepare_promotion(:'prep') prepared \gset
select :'prepared'::jsonb->'fence' fence \gset
select is(:'fence'::jsonb->>'attemptId',:'verify'::jsonb->>'executionId','attempt tied to execution');
savepoint before_claim;
select is(amux.app_promotion_execution('hold',:'verify')->>'state','incomplete','unwritten release held for review');
reset role;
select ok(exists(select from amux.app_environment_operations where id=(:'fence'::jsonb->>'operationId')::uuid
 and state='failed' and finished_at is not null),'no provider claim: finish pre-write attempt only');
select ok(not exists(select from amux.app_environment_operations where environment_id=:'ea' and finished_at is null),
 'target writer released');
rollback to before_claim;
select throws_ok(format('select amux.prepare_promotion(%L)',:'prep'),'PT409',null,'no repeated preparation');
select throws_ok(format('select amux.read_environment_deploy_target(%L)',:'fence'),
 '55000',null,'no promotion fence on ordinary RPC');
select throws_ok(format('select amux.environment_operation(%L,%L,%L,''assert'',%L)',:'reader',:'a',:'ea',:'fence'),
 'PT409',null,'protected remains protected');
select throws_ok(format('select amux.promotion_dispatch(%L,''environment_operation'',''{}'')',:'verify'),
 'PT403',null,'no arbitrary operation');
select jsonb_build_object('p_op',:'fence'::jsonb->'operationId','p_generation',:'fence'::jsonb->'generation',
 'p_app',:'a','p_environment',:'ea') fp \gset
select throws_ok(format('select amux.promotion_dispatch(%L,''assert_environment_fence'',%L)',:'verify',
 :'fp'::jsonb||jsonb_build_object('p_environment',:'et')),'PT409',null,'no sibling permit');
savepoint no_share;
reset role;
delete from amux.agent_member_access where agent_id=:'bot' and member_id=:'reviewer';
select throws_ok(format('select amux.promotion_dispatch(%L,''assert_environment_fence'',%L)',:'verify',:'fp'),
 'PT403',null,'withdrawn agent sharing blocks continuation');
rollback to no_share;
reset role;
update amux.app_environment_permissions set level='read' where app_environment_id=:'ea' and member_id=:'reviewer';
select throws_ok(format('select amux.promotion_dispatch(%L,''assert_environment_fence'',%L)',:'verify',:'fp'),
 'PT403',null,'demoted approver cannot proceed');
rollback to no_share;
select is(amux.promotion_dispatch(:'verify','assert_environment_fence',:'fp'),'true'::jsonb,'dispatch validates fence');
select is(amux.promotion_dispatch(:'verify','reserve_environment_function',:'fp'::jsonb||
 jsonb_build_object('p_account','123','p_region','cn-hangzhou','p_name',:'fname')),'true'::jsonb,'bind target');
select jsonb_build_object('p_user',:'reader','p_app',:'a','p_environment',:'ea','p_fence',:'fence'::jsonb) args,
 jsonb_build_object('appId',:'a','environmentId',:'ea','accountId','123','region','cn-hangzhou',
 'functionName',:'fname','functionId',null) target,
 jsonb_build_object('login','none','routingDigest',repeat('a',64),'minInstances',0) fc_policy \gset
select jsonb_build_object('requestHash',repeat('b',64),'gitCommitSha',repeat('a',40),'revision',repeat('a',40),
 'releaseId',:'rid','target',:'target'::jsonb,'artifact',:'m'::jsonb->'artifact','policy',:'fc_policy'::jsonb) body \gset
create function pg_temp.dispatch(v jsonb,args jsonb,rpc text,step text,b jsonb) returns jsonb language sql as $$
 select amux.promotion_dispatch(v,rpc,args||jsonb_build_object('p_step',step,'p_input',b))
$$;
select throws_ok(format('select amux.fc_candidate(%L,%L,%L,%L,''claim'',%L)',:'reader',:'a',:'ea',:'fence',:'body'),
 'PT409',null,'no promotion via ordinary C1');
select is(pg_temp.dispatch(:'verify',:'args','fc_candidate','claim',:'body')#>'{fcCandidate,from}','null'::jsonb,'C1 first claim');
savepoint after_claim;
select is(amux.app_promotion_execution('failed',:'verify')->>'state','incomplete','failed after claim remains unresolved');
reset role;
select ok(exists(select from amux.app_environment_operations where id=(:'fence'::jsonb->>'operationId')::uuid
 and state='deploying' and finished_at is null and lease_until is null),'claim never unlocked');
rollback to after_claim;
select is(pg_temp.dispatch(:'verify',:'args','fc_candidate','latest',:'body')->>'state','write','one latest writer');
select jsonb_set(:'body','{target,functionId}','"fn"') bound \gset
select is(pg_temp.dispatch(:'verify',:'args','fc_candidate','reserve',:'bound')->>'state','reserved','publish winner');
select is(pg_temp.dispatch(:'verify',:'args','fc_candidate','bound',:'bound'::jsonb||'{"versionId":"42"}')->>'state','bound','numeric version');
reset role;
insert into amux.app_secrets(app_id,app_environment_id,kind,ciphertext,encryption_version)
 values(:'a',:'ea','cron_signing_key',gen_random_uuid()::text,2) returning id secret \gset
set local role service_role;
select jsonb_build_object('target',:'bound'::jsonb->'target','attemptId',:'fence'::jsonb->'attemptId','versionId','42',
 'configRef',:'prepared'::jsonb->'configRef','artifactDigest',:'digest','configVerification','qualified_readback_v1',
 'database',null,'ledgerState','no_database','ledgerDigest',null,
 'secretRefs',jsonb_build_array(jsonb_build_object('kind','cron_signing_key','secretId',:'secret',
 'credentialRevision',1,'gatewayEnvironmentId',null,'revoked',false))) ev \gset
select is(pg_temp.dispatch(:'verify',:'args','fc_candidate','candidate',:'bound'::jsonb||
 jsonb_build_object('versionId','42','evidence',:'ev'::jsonb))->>'state','candidate','capture evidence');
select jsonb_build_object('requestHash',repeat('b',64),'from',null,'to','42','entry',:'fc_policy'::jsonb||jsonb_build_object(
 'target',:'bound'::jsonb->'target','mode','first','versionId','42','checksum','18446744073709551615',
 'endpoint',null,'triggerId',null,'policyDigest',null)) intent \gset
select is(pg_temp.dispatch(:'verify',:'args','fc_switch','alias',:'intent')->>'phase','alias','alias reservation');
select is(pg_temp.dispatch(:'verify',:'args','fc_switch','create',:'intent')->>'phase','create','new trigger');
select jsonb_set(:'intent','{entry}',(:'intent'::jsonb->'entry')||jsonb_build_object('triggerId','http-fixture-2',
 'endpoint','https://fixture.cn-hangzhou-vpc.fcapp.run','policyDigest',repeat('a',64))) verified \gset
select is(pg_temp.dispatch(:'verify',:'args','fc_switch','verified',:'verified')->>'phase','verified','readback');
select :'verified'::jsonb||jsonb_build_object(
 'deployment',jsonb_build_object('runtime','zip','fc_endpoint','https://fixture.cn-hangzhou-vpc.fcapp.run','fc_status','live','git_commit_sha',repeat('a',40)),
 'functionBinding',jsonb_build_object('name',:'fname','id','fn','triggerId','http-fixture-2','account','123','region','cn-hangzhou')) done \gset
select is(pg_temp.dispatch(:'verify',:'args','fc_switch','finish',:'done')->>'servingDeploymentId',
 :'fence'::jsonb->>'attemptId','C1 serving receipt');
select is(amux.app_promotion_execution('released',:'verify'::jsonb||jsonb_build_object('attemptId',:'fence'::jsonb->'attemptId'))->>'state',
 'released','release requires matching verified pointer');
reset role;
select ok(not exists(select from amux.promotion_permits),'no lingering permits');
select ok(not exists(select from amux.app_release_references where release_id=:'rid' and kind='approval'),'release approval hold removed');
select * from finish();
rollback;
