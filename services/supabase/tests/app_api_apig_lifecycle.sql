begin;
select no_plan();
\i fixtures/app_api_b1_entrypoints.psql
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
\i fixtures/app_api_b1_joint.psql
insert into amux.app_api_apig_gateways values(:'env','gw-private','123','cn-hangzhou','env','api');
select gen_random_uuid() req,gen_random_uuid() sid,
 jsonb_build_object('callerAppId',:'a','callerAppEnvironmentId',:'ea','operationId',:'op','method','GET','path',:'path') input \gset
set local role service_role;
select amux.app_api_apig_manage('grant',:'admin',:'b',:'eb',:'req',:'env',:'input',:'sid',repeat('Q',95)||'=');
select is(amux.app_api_apig_next(:'env','worker',30),null::jsonb,'no activation before deployment');
reset role;
select lives_ok(format('select pg_temp.b1_joint_deploy(%L,%L)',:'req','prod'),
 'real B2 deployment admits caller and unsigned APIG target');
select is(amux.app_api_b1_serving(:'a',:'ea',:'env')#>'{material,callers,0,targets}',
 jsonb_build_array(:'eb'::text),'only approved target UUID delivered');
select is(amux.app_api_b1_serving(:'a',:'ea',:'env')#>>'{material,callers,0,mode}','apig','API Key mode');
select is(amux.app_api_b1_serving(:'b',:'eb',:'env')#>'{material,apigTargets}',
 jsonb_build_array(:'env'::text),'provider identifies gateway without signing key');
select is(amux.app_api_b1_serving(:'b',:'eb',:'env')#>'{material,providers}','[]'::jsonb,'no RSA material');
select is(amux.app_api_apig_next(:'env','worker',30),null::jsonb,'no lease without pinned FC evidence');
select current_deployment_id ta,binding_revision tr,api_serving_epoch te from amux.app_environments where id=:'eb' \gset
select current_deployment_id ca,binding_revision cr,api_serving_epoch ce from amux.app_environments where id=:'ea' \gset
select ok(not has_function_privilege(r,'amux.app_api_apig_verified(uuid,uuid,uuid,text,bigint,bigint)','execute'),
 r||' cannot forge a version') from unnest(array['anon','authenticated']) r;
set local role service_role;
select amux.app_api_scoped_binding(:'env',:'a',:'ea','caller') binding \gset
select ok(not amux.app_api_apig_deployed(:'req',1,:'binding',:'ca',:'ta',:'cr',:'tr',:'ce',:'te'),
 'direct delivery cannot bypass independent observation');
select ok(not amux.app_api_apig_verified(:'env',:'eb',:'ta','LATEST',:'te',:'tr'),'mutable qualifier denied');
select ok(not amux.app_api_apig_verified(:'env',:'eb',:'ca','4',:'te',:'tr'),'other attempt denied');
select ok(not amux.app_api_apig_verified(:'env',:'eb',:'ta','4',:'te'::bigint-1,:'tr'),'old serving epoch denied');
select ok(not amux.app_api_apig_verified(:'env',:'eb',:'ta','4',:'te',:'tr'::bigint+1),'wrong binding denied');
select ok(not amux.app_api_apig_verified(:'env',:'ea',:'ca','4',:'ce',:'cr'),'non-target denied');
select ok(amux.app_api_apig_verified(:'env',:'eb',:'ta','4',:'te',:'tr'),'bind verified version');
select ok(amux.app_api_apig_verified(:'env',:'eb',:'ta','4',:'te',:'tr'),'observation replay');
select ok(not amux.app_api_apig_verified(:'env',:'eb',:'ta','5',:'te',:'tr'),'version may not change');
savepoint caller_aba;
reset role;
update amux.app_environments set current_deployment_id=null where id=:'ea';
update amux.app_environments set current_deployment_id=:'ca' where id=:'ea';
set local role service_role;
select is(amux.app_api_apig_next(:'env','worker',30),null::jsonb,'restoring caller pointer cannot reuse an old delivery');
rollback to caller_aba;
savepoint missing_caller;
reset role;
delete from amux.app_api_b1_receipts where attempt_id=:'ca';
set local role service_role;
select is(amux.app_api_apig_next(:'env','worker',30),null::jsonb,'target alone cannot activate');
rollback to missing_caller;
select amux.app_api_apig_next(:'env','worker',30) job \gset
select is(:'job'::jsonb->>'edgeId',:'req','automatic activation');
select (:'job'::jsonb->>'jobId') jid,(:'job'::jsonb->>'lease') lease \gset
select is(amux.app_api_apig_material(:'jid',1,:'lease')#>>'{backend,qualifier}','4','leased physical version');
select is(amux.app_api_apig_material(:'jid',1,:'lease')#>>'{secret,id}',:'sid','delivered credential');
savepoint stale;
reset role;
update amux.app_environments set current_deployment_id=null where id=:'eb';
update amux.app_environments set current_deployment_id=:'ta' where id=:'eb';
set local role service_role;
select ok(not amux.app_api_apig_current(:'jid',1,:'lease'),'old lease cannot survive pointer ABA');
select ok(not amux.app_api_apig_verified(:'env',:'eb',:'ta','4',:'te',:'tr'),'old observer cannot survive pointer ABA');
rollback to stale;
select ok(amux.app_api_apig_finish(:'jid',1,:'lease',repeat('a',64),'consumer','service','route','rule'),'verified publication');
select is(amux.app_api_apig_next(:'env','worker',30),null::jsonb,'no redundant activation');
savepoint lost_publication;
-- Simulate verified target changes without changing the immutable version RPC.
reset role;
update amux.app_api_apig_versions set qualifier='5' where gateway_environment_id=:'env' and environment_id=:'eb';
set local role service_role;
select amux.app_api_apig_next(:'env','worker',30) upgrade_job \gset
select is(:'upgrade_job'::jsonb->'previousPendingQualifiers','[]'::jsonb,'new lease is not its own pending predecessor');
select is(:'upgrade_job'::jsonb#>>'{context,apigQualifier}','5','upgrade leased against new version');
-- APIG applied 5 but its worker lost the ACK. Two leases for 6 then
-- expire before either worker writes. The gateway may still be on 5.
reset role;
update amux.app_api_apig_jobs set lease_until=clock_timestamp()-interval '1 second' where id=:'jid';
update amux.app_api_apig_versions set qualifier='6' where gateway_environment_id=:'env' and environment_id=:'eb';
set local role service_role;
select is(amux.app_api_apig_next(:'env','worker',30)->'previousPendingQualifiers','["5"]'::jsonb,
 'second upgrade sees only the previously leased version');
reset role;
update amux.app_api_apig_jobs set lease_until=clock_timestamp()-interval '1 second' where id=:'jid';
set local role service_role;
select is(amux.app_api_apig_next(:'env','worker',30)->'previousPendingQualifiers','["5","6"]'::jsonb,
 'second upgrade retry retains both possible remote versions');
-- Roll back to the last ACK twice. Repeated leases must not add duplicates.
reset role;
update amux.app_api_apig_jobs set lease_until=clock_timestamp()-interval '1 second' where id=:'jid';
update amux.app_api_apig_versions set qualifier='4' where gateway_environment_id=:'env' and environment_id=:'eb';
set local role service_role;
select amux.app_api_apig_next(:'env','worker',30) rollback_job \gset
select is(:'rollback_job'::jsonb->>'previousQualifier','4','last ACK remains authoritative');
select is(:'rollback_job'::jsonb->'previousPendingQualifiers','["5","6"]'::jsonb,'lost upgrade ACK remains a possible remote version');
reset role;
update amux.app_api_apig_jobs set lease_until=clock_timestamp()-interval '1 second' where id=:'jid';
set local role service_role;
select amux.app_api_apig_next(:'env','worker',30) retry_job \gset
select is(:'retry_job'::jsonb->'previousPendingQualifiers','["5","6"]'::jsonb,'retry of confirmed target preserves pending upgrade');
select ok(amux.app_api_apig_finish(:'jid',1,(:'retry_job'::jsonb->>'lease')::uuid,repeat('b',64),
 'consumer','service','route','rule'),'rollback acknowledged');
reset role;
update amux.app_api_apig_versions set qualifier='7' where gateway_environment_id=:'env' and environment_id=:'eb';
set local role service_role;
select is(amux.app_api_apig_next(:'env','worker',30)->'previousPendingQualifiers','[]'::jsonb,'rollback ACK clears pending upgrade');
rollback to lost_publication;
savepoint peer;
reset role;
select gen_random_uuid() attempt \gset
select format('select amux.begin_environment_release(%L,%L,%L,%L)',:'admin',:'b',:'eb',
 jsonb_build_object('kind','deploy','expectedRevision',amux.read_environment_snapshot(:'actor',:'b',:'eb')->>'revision',
 'idempotencyKey',:'attempt','attemptId',:'attempt','token',gen_random_uuid(),'revision',repeat('a',40),
 'gitCommitSha',repeat('a',40),'sourcePin',jsonb_build_object('appId',:'b','appEnvironmentId',:'eb','branch',branch,
 'bindingRevision',binding_revision::text,'repositoryId','github:12','commitSha',repeat('a',40),'treeSha',repeat('d',40)))) peer_sql
 from amux.app_environments where id=:'eb' \gset
select format('select amux.app_api_apig_rotate(%L,%L,%L,%L,%L,%L)',:'admin',:'a',:'ea',:'env',gen_random_uuid(),:'binding'::jsonb->>'reservationId') rot_sql \gset
select lives_ok(:'peer_sql','target deployment admitted');
select throws_ok(:'rot_sql','PT409','rotation_conflict','rotation cannot invalidate peer deployment');
rollback to peer;
reset role;
select lives_ok(:'rot_sql','rotation admitted');
select throws_ok(:'peer_sql','55000','apig_exit_pending','peer must wait for rotation');
rollback to peer;
savepoint rotated;
select is(amux.app_api_apig_key_status(:'admin',:'a',:'ea',:'env')->>'status','available','caller credential in service');
select gen_random_uuid() fresh_secret,gen_random_uuid() rotation \gset
select amux.app_api_apig_rotate(:'admin',:'a',:'ea',:'env',:'rotation',(:'binding'::jsonb->>'reservationId')::uuid);
select amux.app_api_apig_exit_next(:'env') proof \gset
select ok(amux.app_api_apig_exit_finish(:'proof',:'fresh_secret',repeat('S',95)||'='),'disable delivered key');
select is(amux.app_api_apig_next(:'env','worker',30),null::jsonb,'old delivery does not authorize replacement');
reset role;
select pg_temp.b1_joint_deploy(:'req','prod');
set local role service_role;
select amux.app_api_apig_next(:'env','worker',30) restored \gset
select is(:'restored'::jsonb#>>'{context,callerIdentity,secretId}',:'fresh_secret','new attempt delivers replacement');
select ok(:'restored'::jsonb->>'consumerId' is null and :'restored'::jsonb->>'ruleId' is null
 and :'restored'::jsonb->>'revision'='2','old IDs detached');
select is(:'restored'::jsonb->>'previousQualifier','4','previous physical version scoped to route');
rollback to rotated;
savepoint provider_exit;
reset role;
select amux.environment_operation(:'admin',:'b',:'eb','begin',jsonb_build_object('kind','undeploy','idempotencyKey','off',
 'expectedRevision',amux.environment_operation(:'admin',:'b',:'eb','read','{}')->>'revision')) f \gset
select throws_ok(format('select amux.environment_uninstall(''claim'',%L)',:'f'),'55000',null,'provider has no key but still needs withdrawal ACK');
set local role service_role;
select amux.app_api_apig_next(:'env','worker',30) off_job \gset
select ok(amux.app_api_apig_finish((:'off_job'::jsonb->>'jobId')::uuid,2,(:'off_job'::jsonb->>'lease')::uuid,
 repeat('c',64),null,null,null,null),'provider route removed');
select amux.app_api_apig_exit_next(:'env') off_proof \gset
select ok(:'off_proof'::jsonb->>'reservationId' is null and amux.app_api_apig_exit_finish(:'off_proof',null,null),
 'target withdrawal needs no signing key');
reset role;
select ok(amux.environment_uninstall('claim',:'f')->'lease' is not null,'target claim after ACK');
rollback to provider_exit;
select amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',:'req',null,null,null,null);
select amux.app_api_apig_next(:'env','worker',30) gone \gset
select ok(amux.app_api_apig_finish((:'gone'::jsonb->>'jobId')::uuid,2,(:'gone'::jsonb->>'lease')::uuid,
 repeat('b',64),null,null,null,null),'withdrawal confirmed');
select gen_random_uuid() fresh \gset
select amux.app_api_apig_manage('grant',:'admin',:'b',:'eb',:'fresh',:'env',:'input',gen_random_uuid(),repeat('R',95)||'=');
select is(amux.app_api_apig_next(:'env','worker',30)->>'edgeId',:'fresh','only new intent can reuse existing delivery');
savepoint deploying;
reset role;
select pg_temp.b1_joint_deploy(:'fresh','prod',true);
select id active_op,amux.operation_fence(o)||jsonb_build_object('attempt',o.attempt_id,'revision',o.source_ref,
 'requestHash',o.request_hash,'status','failed') failure
 from amux.app_environment_operations o where environment_id=:'ea' and finished_at is null \gset
select to_jsonb(e) sibling_before from amux.app_environments e where id=:'ap' \gset
set local role service_role;
select amux.app_api_apig_manage('revoke',:'admin',:'b',:'eb',:'fresh',null,null,null,null);
select throws_ok(format('select amux.environment_operation(%L,%L,%L,''finish'',%L)',:'admin',:'a',:'ea',
 :'failure'::jsonb||jsonb_build_object('status',state)),'55000','stale_environment_operation',
 'revoke during deployment blocks '||state) from unnest(array['unknown','succeeded']) state;
reset role;
select ok((select state='deploying' and lease_until is null and finished_at is null
 from amux.app_environment_operations where id=:'active_op'),'unknown remains locked after revoke');
set local role service_role;
select lives_ok(format('select amux.environment_operation(%L,%L,%L,''finish'',%L)',:'admin',:'a',:'ea',:'failure'),
 'trusted definitive failure closes original claim after revocation');
reset role;
select ok((select state='failed' and finished_at is not null from amux.app_environment_operations where id=:'active_op')
 and (select revoked_at is not null from amux.app_api_environment_edges where id=:'fresh'),'failure keeps grant revoked');
select is((select to_jsonb(e) from amux.app_environments e where id=:'ap'),:'sibling_before'::jsonb,'sibling unchanged');
select is(amux.app_api_b1_serving(:'a',:'ea',:'env')#>>'{deployment,id}',:'ca','failed attempt keeps serving release');
rollback to deploying;
select is((select to_jsonb(e) from amux.app_environments e where id=:'ap'),:'sibling_before'::jsonb,
 'rolling back deployment leaves sibling unchanged');
select * from finish();
rollback;
