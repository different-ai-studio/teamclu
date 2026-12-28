-- Normal deploy receipt transaction and its publisher-facing readiness boundary.
begin;
select no_plan();

insert into public.orgs(id,name) values ('00000000-0000-0010-0000-000000000001','Deployment fixture');
insert into auth.users(id,email,aud,role,instance_id) values
 ('00000000-0000-0010-0000-000000000201','receipt-admin@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000'),
 ('00000000-0000-0010-0000-000000000202','receipt-delegate@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.teams(id,slug,name,oid) values
 ('00000000-0000-0010-0000-000000000001','receipt-team','Deployment fixture','00000000-0000-0010-0000-000000000001');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values
 ('00000000-0000-0010-0000-000000000401','00000000-0000-0010-0000-000000000001','member','00000000-0000-0010-0000-000000000201','Receipt admin'),
 ('00000000-0000-0010-0000-000000000402','00000000-0000-0010-0000-000000000001','member','00000000-0000-0010-0000-000000000202','Receipt delegate');
insert into amux.members(id,status) values ('00000000-0000-0010-0000-000000000401','active'),('00000000-0000-0010-0000-000000000402','active');
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,app_code,fc_status,fc_endpoint,fc_function_name) values
 ('00000000-0000-0010-0000-000000000011','00000000-0000-0010-0000-000000000001','00000000-0000-0010-0000-000000000401',
  'Receipt A','receipt-a','static_web','00000000-0000-0010-0000-000000000001','a-7m2q9vx4n8p3','live','https://fixture.invalid','receipt-a'),
 ('00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000001','00000000-0000-0010-0000-000000000401',
  'Receipt B','receipt-b','static_web','00000000-0000-0010-0000-000000000001','a-7m2q9vx4n8p4','live','https://fixture.invalid','receipt-b');
insert into amux.app_api_environments(id,name) values
 ('00000000-0000-0010-0000-000000000101','receipt-primary'),
 ('00000000-0000-0010-0000-000000000102','receipt-other');
do $$ begin
 perform amux.app_api_ensure_caller('00000000-0000-0010-0000-000000000101','00000000-0000-0010-0000-000000000011','receipt-enroll','synthetic ciphertext');
end $$;
insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem) values
 ('00000000-0000-0010-0000-000000000101','00000000-0000-0010-0000-000000000001','00000000-0000-0010-0000-000000000012',
  '00000000-0000-0010-0000-000000000012-v1',E'-----BEGIN PUBLIC KEY-----\npublic fixture\n-----END PUBLIC KEY-----');
insert into amux.app_delegations(delegate_user_id,principal_user_id) values
 ('00000000-0000-0010-0000-000000000202','00000000-0000-0010-0000-000000000201');

create function pg_temp.stage_start(p_app uuid,p_attempt uuid,p_token text)
returns uuid language plpgsql as $$
declare operation uuid;
begin
 update amux.apps set fc_status='awaiting_build',deploy_attempt_id=p_attempt,deploy_token=p_token where id=p_app;
 operation := (amux.begin_app_lifecycle(p_app,'deploy',p_token)->>'id')::uuid;
 update amux.apps set fc_status='deploying' where id=p_app;
 update amux.app_lifecycle_operations set in_flight=true,
  snapshot=snapshot||jsonb_build_object('archiveAttemptId',p_attempt) where id=operation;
 return operation;
end $$;
create temporary table receipt_test_attempts(label text primary key, operation uuid, attempt uuid, token text);
insert into receipt_test_attempts
 select 'a-first',pg_temp.stage_start('00000000-0000-0010-0000-000000000011','00000000-0000-0010-0000-000000000301','first-token'),
 '00000000-0000-0010-0000-000000000301','first-token';
insert into receipt_test_attempts
 select 'b-key',pg_temp.stage_start('00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000302','key-token'),
 '00000000-0000-0010-0000-000000000302','key-token';

create function pg_temp.stage_finish(p_label text,p_role text default 'a',p_bad text default '')
returns jsonb language sql as $$
 select amux.app_api_stage_one_finalize_deploy(
  case when p_bad='environment' then '00000000-0000-0010-0000-000000000102'::uuid else '00000000-0000-0010-0000-000000000101' end,
  case when p_role='a' then '00000000-0000-0010-0000-000000000011'::uuid else '00000000-0000-0010-0000-000000000012' end,
  '00000000-0000-0010-0000-000000000202', t.operation, t.token, 'receipt-'||p_role,
  case when p_bad='attempt' then gen_random_uuid() else t.attempt end,
  case when p_role='a' then 'sha256:'||repeat('a',64) else repeat('b',40) end,
  case when p_role='a' then (select jsonb_build_object('id',c.id,'revision',c.credential_revision,
    'ciphertextHash',encode(sha256(convert_to(case when p_bad='secret' then 'mismatch' else 'synthetic ciphertext' end,'UTF8')),'hex'))
    from amux.app_api_callers c where c.app_id='00000000-0000-0010-0000-000000000011') end,
  case when p_role='b' then (select jsonb_build_object('keyId',k.key_id,'revision',k.revision,
    'pemHash',encode(sha256(convert_to(case when p_bad='key' then 'mismatch' else k.public_key_pem end,'UTF8')),'hex'),
    'thumbprint',repeat('w',43)) from amux.app_api_signing_keys k where k.app_id='00000000-0000-0010-0000-000000000012') end,
  case when p_bad <> 'evidence' then jsonb_build_object('functionId','provider-'||p_role,'deployMarker',md5(t.label),
    'artifactKind','fc-zip-checksum','artifactIdentity','1234567890') end,
  jsonb_build_object('fc_endpoint','https://fixture.invalid','runtime','node','uses_app_code_domain',false,'start_spec','{}'::jsonb,
    'env_deployed_at',now(),'deployed_revision',case when p_role='a' then 'sha256:'||repeat('a',64) else repeat('b',40) end,
    'git_commit_sha',case when p_bad='spoof_git' then repeat('x',40) when p_role='b' then repeat('b',40) end,
    'deployed_auth_mode','none','deployed_type','static_web')
 )
 from receipt_test_attempts t where t.label=p_label;
$$;

select ok(has_function_privilege('service_role','amux.app_api_stage_one_deploy_enrollment(uuid,uuid)','EXECUTE'),'service can load enrollment');
select ok(not has_function_privilege('authenticated','amux.app_api_stage_one_deploy_enrollment(uuid,uuid)','EXECUTE'),'normal users cannot read encrypted enrollment');
select ok(not has_function_privilege('authenticated','amux.app_api_stage_one_finalize_deploy(uuid,uuid,uuid,uuid,text,text,uuid,text,jsonb,jsonb,jsonb,jsonb)','EXECUTE'),'normal users cannot forge receipts');
select ok(not has_function_privilege('service_role','amux.app_api_ack_caller_deploy(uuid,uuid,integer,text)','EXECUTE'),'revision-only acknowledgment is retired');
select ok(not has_table_privilege('service_role','amux.app_api_stage_one_deploy_receipts','INSERT'),'service can only commit receipts through RPC');
select ok(not has_table_privilege('authenticated','amux.app_api_stage_one_deploy_receipts','SELECT'),'receipt is private control-plane metadata');
select throws_ok($$select pg_temp.stage_finish('a-first','a','attempt')$$,'PT409','app_api_deployment_attempt_mismatch','different preflight attempt rejected');
select throws_ok($$select pg_temp.stage_finish('a-first','a','environment')$$,'PT409','app_api_deployment_caller_mismatch','different environment rejected');
select throws_ok($$select pg_temp.stage_finish('a-first','a','secret')$$,'PT409','app_api_deployment_caller_mismatch','ciphertext change defeats old credential receipt');
select throws_ok($$select pg_temp.stage_finish('b-key','b','key')$$,'PT409','app_api_deployment_key_mismatch','key change defeats old projection receipt');
select throws_ok($$select pg_temp.stage_finish('a-first','a','evidence')$$,'PT409','app_api_deployment_evidence_missing','missing provider evidence rejected');
select throws_ok($$select pg_temp.stage_finish('a-first','a','spoof_git')$$,'PT409','app_api_deployment_revision_mismatch','imported revision cannot carry a spoofed commit');
update amux.app_lifecycle_operations set snapshot=snapshot-'archiveAttemptId'
 where id=(select operation from receipt_test_attempts where label='a-first');
select throws_ok($$select pg_temp.stage_finish('a-first')$$,'PT409','app_api_deployment_archive_mismatch','archive requires attempt-scoped reservation');
update amux.app_lifecycle_operations set snapshot=snapshot||jsonb_build_object('archiveAttemptId',t.attempt)
 from receipt_test_attempts t where id=t.operation and t.label='a-first';
select is((select count(*)::int from amux.app_api_stage_one_deploy_receipts),0,'failed attempts leave no receipt');
select is((select count(*)::int from amux.apps where id in (
  '00000000-0000-0010-0000-000000000011','00000000-0000-0010-0000-000000000012') and fc_status='deploying'),2,'failed receipt writes leave attempt in progress');
select is(pg_temp.stage_finish('a-first')->>'fc_status','live','delegated App admin commits caller deployment');
select is(pg_temp.stage_finish('b-key','b')->>'fc_status','live','provider public key deployment commits');
select is((select git_commit_sha from amux.apps where id='00000000-0000-0010-0000-000000000011'),null::text,'imported App digest stays outside git_commit_sha');
select is((select git_commit_sha from amux.apps where id='00000000-0000-0010-0000-000000000012'),repeat('b',40),'hosted App retains its verified git SHA');
select is((select deployed_revision from amux.app_api_callers where environment_id='00000000-0000-0010-0000-000000000101'),1,'caller revision acknowledged');
select is((select deployed_revision from amux.app_api_signing_keys where environment_id='00000000-0000-0010-0000-000000000101'),null::integer,'env public key does not acknowledge RS256 entry');
select is((select public_key_thumbprint from amux.app_api_stage_one_deploy_receipts where signing_key_id is not null),repeat('w',43),'public thumbprint persists');
select is((select count(*)::int from amux.app_lifecycle_operations where id in (select operation from receipt_test_attempts)
 and status='succeeded' and not in_flight),2,'matching lifecycle is completed atomically');
select throws_ok($$select pg_temp.stage_finish('a-first')$$,'PT409','app_api_deployment_attempt_mismatch','receipt replay cannot acknowledge again');

do $$ begin
 perform amux.app_api_stage_one_put_route('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000101',
  '00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000501',0,
  '{"method":"GET","path":"/internal/api/v1/receipt","callerAppIds":["00000000-0000-0010-0000-000000000011"],"enabled":true}','route');
end $$;
select is(amux.app_api_stage_one_publisher_source('00000000-0000-0010-0000-000000000101',2147483647)->'routes','[]'::jsonb,'normal B deployment cannot publish its HS256 entry');
update amux.app_api_signing_keys set deployed_revision=1,deployed_app_revision=repeat('b',40)
  where environment_id='00000000-0000-0010-0000-000000000101';
select is(jsonb_array_length(amux.app_api_stage_one_publisher_source('00000000-0000-0010-0000-000000000101',2147483647)->'routes'),1,
 'normal caller receipt is consumed when an independent B entry fixture is ready');
savepoint provider_preflight;
update amux.apps set deploy_attempt_id=gen_random_uuid() where id='00000000-0000-0010-0000-000000000012';
select is((select deployed_attempt_id from amux.app_api_signing_keys where environment_id='00000000-0000-0010-0000-000000000101'),
 (select attempt_id from amux.app_api_stage_one_deploy_receipts where signing_key_id is not null),
 'a new B reservation does not replace the live signing receipt');
create temp table active_release as select * from amux.app_api_stage_one_publisher_direct_claim(
 '00000000-0000-0010-0000-000000000101',60);
select ok((select amux.app_api_stage_one_publisher_snapshot(environment_id,id,generation,lease_token) is not null from active_release),'read eligible grant');
select ok((select amux.app_api_stage_one_publisher_prepare(environment_id,id,generation,lease_token,repeat('b',64)) from active_release),'prepare eligible grant');
select ok((select amux.app_api_stage_one_publisher_finish(environment_id,id,generation,lease_token,true,repeat('b',64),null) from active_release),'ack eligible grant');
select ok(amux.app_api_stage_one_publisher_can_refresh('00000000-0000-0010-0000-000000000101',
 '00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000011'),'current acknowledged A to B can refresh');
update amux.app_api_environments set generation=generation+1 where id='00000000-0000-0010-0000-000000000101';
select ok(not amux.app_api_stage_one_publisher_can_refresh('00000000-0000-0010-0000-000000000101',
 '00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000011'),'unacknowledged change blocks renewal even with live route');
update amux.app_api_signing_keys set deployed_revision=null,deployed_app_revision=null
 where environment_id='00000000-0000-0010-0000-000000000101';
select is((select deployed_attempt_id from amux.app_api_signing_keys where environment_id='00000000-0000-0010-0000-000000000101'),
 null::uuid, 'invalidation clears B signing receipt even on an identical build');
rollback to provider_preflight;
update amux.apps set deploy_attempt_id='00000000-0000-0010-0000-000000000304',deploy_token='cancelled-preflight'
 where id='00000000-0000-0010-0000-000000000011';
select is(jsonb_array_length(amux.app_api_stage_one_publisher_source('00000000-0000-0010-0000-000000000101',2147483647)->'routes'),1,
 'a new preflight reservation does not invalidate the live caller receipt');
select is(amux.cancel_app_deploy_preflight('00000000-0000-0010-0000-000000000011','first-token'),false,
 'a stale token cannot cancel a newer preflight');
select is((select deploy_token from amux.apps where id='00000000-0000-0010-0000-000000000011'),
 'cancelled-preflight','stale cancellation preserves the current reservation');
select is(amux.cancel_app_deploy_preflight('00000000-0000-0010-0000-000000000011','cancelled-preflight'),true,
 'exact cancellation releases the preflight token');
select is((select deploy_token from amux.apps where id='00000000-0000-0010-0000-000000000011'),
 null::text,'successful cancellation clears the token');
select is(amux.cancel_app_deploy_preflight('00000000-0000-0010-0000-000000000011','cancelled-preflight'),false,
 'repeating cancellation has no reservation to release');
select is((select fc_status from amux.apps where id='00000000-0000-0010-0000-000000000011'),
 'live','canceling preflight preserves the live App status');
select is((select attempt_id from amux.app_api_stage_one_deploy_receipts where app_id='00000000-0000-0010-0000-000000000011'),
 (select attempt from receipt_test_attempts where label='a-first'),'canceling preflight preserves the original receipt');
select is((select deployed_attempt_id from amux.app_api_callers where app_id='00000000-0000-0010-0000-000000000011'),
 (select attempt from receipt_test_attempts where label='a-first'),'canceling preflight preserves the confirmed credential attempt');
select is(jsonb_array_length(amux.app_api_stage_one_publisher_source('00000000-0000-0010-0000-000000000101',2147483647)->'routes'),1,
 'canceled preflight leaves the live caller receipt eligible');
update amux.apps set deploy_attempt_id='00000000-0000-0010-0000-000000000305',deploy_token='expired-preflight'
 where id='00000000-0000-0010-0000-000000000011';
-- Preflight expiration is enforced by FC. Its replacement only changes the
-- reservation columns, as this UPDATE does below.
update amux.apps set deploy_attempt_id='00000000-0000-0010-0000-000000000306',deploy_token='replacement-preflight'
 where id='00000000-0000-0010-0000-000000000011' and deploy_token='expired-preflight';
select is(jsonb_array_length(amux.app_api_stage_one_publisher_source('00000000-0000-0010-0000-000000000101',2147483647)->'routes'),1,
 'replacing an expired preflight leaves the live caller receipt eligible');

update amux.app_secrets set ciphertext='post-receipt replacement'
 where app_id='00000000-0000-0010-0000-000000000011';
select is(amux.app_api_stage_one_publisher_source('00000000-0000-0010-0000-000000000101',2147483647)#>'{callers,0,ciphertext}','null'::jsonb,
 'publisher forces a retry instead of withdrawing a route on credential drift');
update amux.app_secrets set ciphertext='synthetic ciphertext'
 where app_id='00000000-0000-0010-0000-000000000011';
create temporary table receipt_test_saved as
 select * from amux.app_api_stage_one_deploy_receipts where caller_id is not null;
delete from amux.app_api_stage_one_deploy_receipts where caller_id is not null;
select is(amux.app_api_stage_one_publisher_source('00000000-0000-0010-0000-000000000101',2147483647)->'routes','[]'::jsonb,
 'publisher omits revision-only historical ACK without a receipt');
insert into amux.app_api_stage_one_deploy_receipts select * from receipt_test_saved;

insert into receipt_test_attempts
 select 'a-second',pg_temp.stage_start('00000000-0000-0010-0000-000000000011','00000000-0000-0010-0000-000000000303','second-token'),
 '00000000-0000-0010-0000-000000000303','second-token';
select is(amux.app_api_stage_one_publisher_source('00000000-0000-0010-0000-000000000101',2147483647)->'routes','[]'::jsonb,'redeploy invalidation removes earlier readiness');
select is((select deployed_attempt_id from amux.app_api_callers where app_id='00000000-0000-0010-0000-000000000011'),
 null::uuid,'actual redeploy clears the live receipt pointer');

select throws_ok($$select pg_temp.stage_finish('a-first')$$,'PT409','app_api_deployment_attempt_mismatch','old receipt cannot commit while same-SHA redeploy owns lifecycle');
delete from amux.app_delegations where delegate_user_id='00000000-0000-0010-0000-000000000202';
select throws_ok($$select pg_temp.stage_finish('a-second')$$,'PT403','app_api_forbidden','admin revoke fences final receipt');
insert into amux.app_delegations(delegate_user_id,principal_user_id) values
 ('00000000-0000-0010-0000-000000000202','00000000-0000-0010-0000-000000000201');
select is(pg_temp.stage_finish('a-second')->>'deployed_revision','sha256:'||repeat('a',64),'new same-revision deployment commits its own verified attempt');
select is((select count(distinct provider_deploy_marker)::int from amux.app_api_stage_one_deploy_receipts
 where app_id='00000000-0000-0010-0000-000000000011'),2,'same-SHA deployments retain distinct durable markers');
select is(amux.app_api_stage_one_publisher_source('00000000-0000-0010-0000-000000000101',2147483647)->'routes','[]'::jsonb,'new caller readiness does not restore disabled authorization');

do $$
declare op uuid; route_version integer;
begin
 select version into route_version from amux.app_api_stage_one_routes where id='00000000-0000-0010-0000-000000000501';
 perform amux.app_api_stage_one_put_route('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000101',
  '00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000501',route_version,
  '{"method":"GET","path":"/internal/api/v1/receipt","callerAppIds":["00000000-0000-0010-0000-000000000011"],"enabled":true}','route-again');

 op:=pg_temp.stage_start('00000000-0000-0010-0000-000000000011','00000000-0000-0010-0000-000000000307','legacy-token');
 update amux.apps set fc_status='live',deploy_token=null,deploy_started_at=null
   where id='00000000-0000-0010-0000-000000000011';
 perform amux.finish_app_lifecycle(op,'legacy-token');
 select version into route_version from amux.app_api_stage_one_routes where id='00000000-0000-0010-0000-000000000501';
 perform amux.app_api_stage_one_put_route('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000101',
  '00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000501',route_version,
  '{"method":"GET","path":"/internal/api/v1/receipt","callerAppIds":["00000000-0000-0010-0000-000000000011"],"enabled":true}','route-after-legacy');
end $$;
select is((select deployed_attempt_id from amux.app_api_callers where app_id='00000000-0000-0010-0000-000000000011'),
 null::uuid,'successful legacy redeploy of identical source cannot retain the previous receipt pointer');
select is(amux.app_api_stage_one_publisher_source('00000000-0000-0010-0000-000000000101',2147483647)->'routes','[]'::jsonb,
 'historical verified caller receipt stays ineligible after a successful legacy redeploy');

select * from finish();
rollback;
