begin;
-- The compatibility migration precedes the reviewed owner-only switch.
\i fixtures/app_api_b1_entrypoints.psql
select no_plan();
\i fixtures/app_api_catalog.sql
select pg_temp.catalog('draft',pg_temp.draft(0,'first')) draft \gset
select pg_temp.catalog('publish',pg_temp.publish(:'draft')) published \gset
\set name_a 'Prod'
\set name_b 'Prod'
\i fixtures/app_api_scoped_initial.sql
insert into amux.app_forge_repos(app_id,remote_url) values(:'a','https://forge.invalid/test/repo.git');
select format('select amux.manage_app_environment(%L,%L,''reserve'',%L)',:'admin',:'a',
 '{"name":"Extra","branch":"extra","idempotencyKey":"extra"}') reserve_sql \gset
savepoint management;
select lives_ok(:'reserve_sql','valid remote and request can reserve before onboarding');
select environment_id registration from amux.app_environment_registrations where app_id=:'a' \gset
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(:'env',:'a',:'ea','gateway.test');
select throws_ok(format('select amux.manage_app_environment(%L,%L,''finish'',%L)',:'admin',:'a',
 jsonb_build_object('appEnvironmentId',:'registration','idempotencyKey','extra')),
 'PT409','environment_conflict','placement prevents completing a pending registration');
select is((select count(*) from amux.app_environments where app_id=:'a'),1::bigint,'no second environment persisted');
rollback to management;
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(:'env',:'a',:'ea','gateway.test');
select throws_ok(:'reserve_sql','PT409','environment_conflict','placement alone blocks second environment');
rollback to management;
savepoint legacy;
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state,thumbprint)
 values(:'env',:'team',:'a','provider','ready',repeat('v',43));
select throws_ok(:'reserve_sql',
 'PT409','environment_conflict','v1 dependency blocks second environment');
insert into amux.app_environments(app_id,name,branch) values(:'a','Legacy','main') returning id legacy_id \gset
select throws_ok(format('select amux.environment_operation(%L,%L,%L,''begin'',%L)',:'admin',:'a',:'legacy_id','{"kind":"deploy"}'),
 '55000','lifecycle_conflict','v1 dependency blocks deployment');
rollback to legacy;
select gen_random_uuid()::text et_config \gset
insert into amux.app_environments(app_id,name,branch,desired_config_ref)
 values(:'a','Test','main',:'et_config') returning id et \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','Test','main') returning id bt \gset
\set actor '00000000-0000-0010-0000-000000000401'
\set path '/internal/api/v1/items'
select id op from amux.app_api_operations where app_id=:'b' and path=:'path' \gset
insert into amux.app_api_gateway_candidates values(:'a',:'ea',:'env'),(:'a',:'et',:'env'),(:'b',:'eb',:'env');
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(:'env',:'a',:'ea','gateway.test'),(:'env',:'a',:'et','gateway.test'),(:'env',:'b',:'eb','gateway.test');
insert into amux.app_environment_gateways values(:'a',:'et',:'env'),(:'b',:'eb',:'env');
insert into amux.app_api_environment_operations(app_id,app_environment_id,gateway_environment_id,operation_id)
 values(:'b',:'eb',:'env',:'op');
select amux.app_api_issue_environment_caller(:'env',:'a',:'et',generation,gen_random_uuid(),gen_random_uuid(),'fixture') caller
 from amux.app_environments where id=:'et' \gset
select amux.app_api_issue_environment_caller(:'env',:'a',:'ea',generation,gen_random_uuid(),gen_random_uuid(),'sibling') sibling
 from amux.app_environments where id=:'ea' \gset
select amux.app_api_stage_environment_identity(:'env',:'b',:'eb','provider',null,'prod',repeat('p',43)) provider \gset
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'et',:'b',:'eb',:'op','GET',:'path') scope \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'et',:'b',:'eb',:'op','GET',:'path',:'scope',gen_random_uuid()) edge \gset
select jsonb_build_object('kind','deploy','expectedRevision',:'scope'::jsonb->>'callerRevision',
 'idempotencyKey','deploy','attemptId',gen_random_uuid(),'token','fixture','revision',repeat('a',40),
 'gitCommitSha',repeat('a',40),'sourcePin',jsonb_build_object('appId',:'a','appEnvironmentId',:'et','branch','main',
 'bindingRevision',:'scope'::jsonb->>'callerBindingRevision','repositoryId','github:12','commitSha',repeat('a',40),'treeSha',repeat('d',40))) body \gset
select format('select amux.begin_environment_release(%L,%L,%L,%L)',:'admin',:'a',:'et',:'body') start_sql \gset
savepoint no_edge;
select amux.app_api_revoke_environment_edge(:'actor',:'edge');
select throws_ok(:'start_sql','55000','lifecycle_conflict','no live edge denies scoped deployment');
rollback to no_edge;
savepoint placement_only;
delete from amux.app_environment_gateways;
select throws_ok(:'reserve_sql','PT409','environment_conflict','scoped identities without legacy gateways block reserve');

select amux.app_api_revoke_environment_edge(:'actor',:'edge') retired \gset
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'et',:'b',:'eb',:'op','GET',:'path') refreshed \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'et',:'b',:'eb',:'op','GET',:'path',:'refreshed',gen_random_uuid()) placement_edge \gset

select lives_ok(format('select amux.begin_environment_release(%L,%L,%L,%L)',:'admin',:'a',:'et',
 jsonb_set(jsonb_set(:'body','{expectedRevision}',:'refreshed'::jsonb->'callerRevision'),
 '{sourcePin,bindingRevision}',:'refreshed'::jsonb->'callerBindingRevision')),
 'explicitly approved placement-only admission');
rollback to placement_only;

-- End race fixture
select ok(not has_function_privilege(r,'amux.app_api_b1_scope_allowed(uuid,uuid,text,uuid)','execute')
 and not has_function_privilege(r,'amux.app_api_b1_lock(uuid,uuid)','execute')
 and not has_table_privilege(r,'amux.app_api_deploy_scopes','select,insert,update,delete'),r||' cannot supply a deployment scope')
 from unnest(array['anon','authenticated','service_role']) r;
select ok(not amux.app_api_b1_scope_allowed(:'a',:'et','deploy',null),'null operation cannot authorize');
select throws_ok(:'reserve_sql',
 'PT409','environment_conflict','no additional environment on gateway app');
select throws_ok(format('select amux.environment_operation(%L,%L,%L,''begin'',%L)',:'admin',:'a',:'ea',
 :'body'::jsonb||jsonb_build_object('expectedRevision',amux.read_environment_snapshot(:'actor',:'a',:'ea')->>'revision')),
 '55000','lifecycle_conflict','no sibling admission');
savepoint blocked;
update amux.app_environments set protected=true where id=:'et';
select throws_ok(:'start_sql','PT409','protected_environment','protected deploy requires approval');
rollback to blocked;
insert into amux.app_environment_gateways values(:'a',:'ea',:'env');
select throws_ok(:'start_sql','55000','lifecycle_conflict','unclassified association blocks app');
rollback to blocked;
insert into amux.app_member_access(app_id,member_id,permission_level)
 values(:'a','00000000-0000-0010-0000-000000000402','write');
select throws_ok(replace(:'start_sql',:'admin',:'writer'),'PT403','forbidden','non-admin cannot deploy');
rollback to blocked;
savepoint cancelled;
select amux.begin_environment_release(:'admin',:'a',:'et',:'body') cancelled \gset
select amux.environment_operation(:'admin',:'a',:'et','cancel',:'cancelled') done \gset
select format('select amux.begin_environment_release(%L,%L,%L,%L)',:'admin',:'a',:'et',:'body'::jsonb||
 jsonb_build_object('expectedRevision',amux.read_environment_snapshot(:'actor',:'a',:'et')->>'revision',
 'attemptId',gen_random_uuid(),'idempotencyKey','retry','token','retry')) retry_sql \gset
select lives_ok(:'retry_sql','new attempt takes a fresh confirmation after cancellation');
select is((select count(distinct operation_id) from amux.app_api_deploy_scopes
 where environment_id=:'et'),2::bigint,'retry cannot borrow the cancelled operation scope');
rollback to cancelled;
savepoint unpinned;
select amux.environment_operation(:'admin',:'a',:'et','begin',:'body'::jsonb-'sourcePin') raw \gset
select throws_ok(format('select amux.environment_operation(%L,%L,%L,''upload'',%L)',:'admin',:'a',:'et',
 :'raw'::jsonb||jsonb_build_object('gitCommitSha',repeat('a',40))),'PT409','release_required','raw B1 cannot start unpinned upload');
rollback to unpinned;
-- A drain may reclaim an expired pre-FC reservation. Recovery still needs a
-- fresh permit and a new attempt; the successful release below uses both.
select gen_random_uuid() barrier,amux.begin_environment_release(:'admin',:'a',:'et',:'body'::jsonb||
 jsonb_build_object('idempotencyKey','abandoned','token','abandoned','attemptId',gen_random_uuid())) abandoned \gset
update amux.app_environment_operations set lease_until=clock_timestamp()-interval '1 second'
 where id=(:'abandoned'::jsonb->>'operationId')::uuid;
select ok(amux.drain_environment_operations(:'a',:'barrier'),'drain reclaims expired reservation');
select ok((select o.state='cancelled' and o.finished_at is not null and d.status='cancelled' and d.finished_at is not null
 from amux.app_environment_operations o join amux.app_environment_deployments d on d.id=o.attempt_id
 where o.id=(:'abandoned'::jsonb->>'operationId')::uuid),'abandoned operation and attempt terminal');
select ok(amux.drain_environment_operations(:'a',:'barrier',true),'release reclaimed reservation barrier');
select jsonb_set(:'body','{expectedRevision}',amux.read_environment_snapshot(:'actor',:'a',:'et')->'revision') body \gset
select format('select amux.begin_environment_release(%L,%L,%L,%L)',:'admin',:'a',:'et',:'body') start_sql \gset
select ok(exists(select from amux.app_api_deploy_scopes where operation_id=(:'abandoned'::jsonb->>'operationId')::uuid),
 'drain preserves the abandoned snapshot for audit');
-- One deployment can serve two independent operations. Revoking either
-- after claim must block success without stranding a definitive failure.
\set second_path '/internal/api/v1/stats'
select id second_op from amux.app_api_operations where app_id=:'b' and path=:'second_path' \gset
insert into amux.app_api_environment_operations(app_id,app_environment_id,gateway_environment_id,operation_id)
 values(:'b',:'eb',:'env',:'second_op');
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'et',:'b',:'eb',:'second_op','GET',:'second_path') second_scope \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'et',:'b',:'eb',:'second_op','GET',
 :'second_path',:'second_scope',gen_random_uuid()) second_edge \gset
select lives_ok(:'start_sql','scoped Test deployment admitted after drain and explicit reapproval');
select amux.operation_fence(o) f,o.id oid from amux.app_environment_operations o
 where environment_id=:'et' and finished_at is null \gset
select is((select count(*) from amux.app_api_deploy_scopes where operation_id=:'oid'
 and edge_id in (:'edge',:'second_edge')),2::bigint,
 'current confirmation bound to the exact edge and operation');
select ok(not exists(select from amux.app_api_deploy_scopes where environment_id=:'eb'),
 'caller confirmation does not admit the provider');
select ok(not amux.app_api_b1_scope_allowed(:'a',:'et','undeploy',:'oid'),'action is bound');
create function pg_temp.op(e uuid,action text,body jsonb) returns jsonb language sql as $$
 select amux.environment_operation('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',e,action,body)
$$;
select throws_ok(format('select pg_temp.op(%L,''assert'',%L)',:'et',:'f'::jsonb||'{"generation":"999"}'),
 '55000','stale_environment_operation','wrong generation');
savepoint lease;
update amux.app_environment_operations set lease_until=null where id=:'oid';
select throws_ok(format('select pg_temp.op(%L,''assert'',%L)',:'et',:'f'),'55000','stale_environment_operation','missing reservation lease');
rollback to lease;
update amux.app_environment_operations set lease_until=clock_timestamp()-interval '1 second' where id=:'oid';
select throws_ok(format('select pg_temp.op(%L,''assert'',%L)',:'et',:'f'),'55000','stale_environment_operation','expired reservation lease');
rollback to lease;
update amux.app_environments set protected=true where id=:'eb';
select throws_ok(format('select pg_temp.op(%L,''assert'',%L)',:'et',:'f'),'PT409','app_api_context_conflict','provider protected after admission');
rollback to lease;
\i fixtures/app_api_b1_joint.psql
-- Cross-check against the independent Node OSS checksum beyond signed bigint.
select is(pg_temp.b1_joint_zip(:'a',:'et','00000000-0000-4000-8000-000000000003')->>'crc64',
 '18432251483595521456','ZIP CRC64 retains unsigned precision');
select 'sha256:'||repeat('b',64) digest \gset
select jsonb_build_object('source',:'body'::jsonb->'sourcePin','buildInputDigest',:'digest','migrationDigest',:'digest',
 'declarationDigest',:'digest','configKeys','[]'::jsonb,
 'artifact',pg_temp.b1_joint_zip(:'a',:'et',(:'f'::jsonb->>'attemptId')::uuid)) manifest \gset
select pg_temp.op(:'et','upload',:'f'::jsonb||jsonb_build_object('gitCommitSha',repeat('a',40),'archiveAttemptId',:'f'::jsonb->>'attemptId'));
select code n from amux.app_environments where id=:'et' \gset
select pg_temp.op(:'et','uploaded',:'f'::jsonb||jsonb_build_object('fc_function_name',:'n','fc_region','cn-hangzhou')) uploaded \gset
select amux.seal_release(:'admin',:'a',:'et',:'f',:'manifest',:'et_config') release \gset
select amux.pin_environment_address(:'et','123','cn-hangzhou',:'n',null,(:'f'::jsonb->>'generation')::bigint);
select :'f'::jsonb||jsonb_build_object('gitCommitSha',repeat('a',40),'revision',repeat('a',40),'requestHash',repeat('b',64)) claim \gset
-- environmentCommit serializes attempt alongside attemptId and omits undefined fields.
select :'f'::jsonb||jsonb_build_object('attempt',:'f'::jsonb->>'attemptId','revision',repeat('a',40),
 'requestHash',repeat('b',64),'status','failed') failed_body \gset
select format('select pg_temp.op(%L,''finish'',%L)',:'et',:'failed_body') failed_sql \gset
savepoint pre_claim;
select ok(amux.app_api_revoke_environment_edge(:'actor',:'edge'),'target revokes before claim');
select throws_ok(:'failed_sql','55000','stale_environment_operation','unclaimed build cannot report provider failure');
select throws_ok(format('select pg_temp.op(%L,''claim'',%L)',:'et',:'claim'),
 '55000','stale_environment_operation','revocation blocks claim');
rollback to pre_claim;
release savepoint pre_claim;
select throws_ok(format('select pg_temp.op(%L,''claim'',%L)',:'et',:'claim'),
 '55000','b1_evidence_required','scoped deployment cannot dispatch with runtime disabled');
select :'claim'::jsonb||'{"b1Enabled":true}' claim \gset
select pg_temp.op(:'et','claim',:'claim') claimed \gset
select ok((select lease_until is null and state='deploying' and finished_at is null from amux.app_environment_operations where id=:'oid'),
 'claimed deployment owns exclusive fence with no build expiry');
select gen_random_uuid() claimed_barrier \gset
select ok(not amux.drain_environment_operations(:'a',:'claimed_barrier'),'drain waits for provider outcome');
select ok((select o.state='deploying' and o.finished_at is null and d.status='running' and d.finished_at is null
 from amux.app_environment_operations o join amux.app_environment_deployments d on d.id=o.attempt_id
 where o.id=:'oid'),'null build lease is not an expired claim');
select ok(amux.drain_environment_operations(:'a',:'claimed_barrier',true),'owner releases barrier before provider finish');
select throws_ok(format('select pg_temp.op(%L,''cancel'',%L)',:'et',:'f'),'55000','stale_environment_operation','unknown outcome stays locked');
select release_id rid from amux.app_environment_deployments where id=(:'f'::jsonb->>'attemptId')::uuid \gset
set local role service_role;
select amux.app_api_b1_deployment(:'admin',:'f',repeat('b',64),:'rid',null) material \gset
select is(jsonb_array_length(:'material'::jsonb->'callers'),1,'two operations use one caller binding');
select is(jsonb_array_length(:'material'::jsonb#>'{callers,0,targets}'),1,'same host injected once');
select throws_ok(format('select amux.app_api_b1_deployment(%L,%L,%L,%L,null)',:'admin',:'f',repeat('e',64),:'rid'),
 '55000','stale_environment_operation','old claim cannot obtain caller material');
select throws_ok(format('select amux.app_api_b1_deployment(%L,%L,%L,%L,%L)',:'admin',:'f',repeat('b',64),:'rid','{}'),
 '55000','stale_environment_operation','unaudited recovery refused');
reset role;
select format('select pg_temp.op(%L,''finish'',%L)',:'et',:'failed_body'::jsonb||jsonb_build_object('status','succeeded',
 'gateway',jsonb_build_object('releaseId',:'rid','identityDigest',:'material'::jsonb->>'identityDigest','recovery',null,
 'receipt',jsonb_build_object('deployMarker',repeat('a',32),'functionId',:'n','artifactKind','fc-zip-checksum',
 'artifactIdentity',:'manifest'::jsonb#>>'{artifact,crc64}')),
 'deployment',jsonb_build_object('runtime','zip','fc_endpoint','https://caller.cn-hangzhou-vpc.fcapp.run','fc_status','live','git_commit_sha',repeat('a',40)),
 'functionBinding',jsonb_build_object('name',:'n','id',:'n','triggerId','http-'||:'n','account','123','region','cn-hangzhou'))) success_sql \gset
savepoint post_claim;
select lives_ok(:'failed_sql','failed finish before revocation');
select lives_ok(:'failed_sql','same trusted failure replay succeeds without revocation');
rollback to post_claim;
select to_jsonb(e) sibling_before from amux.app_environments e where id=:'ea' \gset
select ok(amux.app_api_revoke_environment_edge(:'actor',:'edge'),'target revokes after claim');
select throws_ok(format('select pg_temp.op(%L,''assert'',%L)',:'et',:'f'),
 '55000','stale_environment_operation','revocation still blocks normal assert');
select throws_ok(:'success_sql','55000','stale_environment_operation','revocation blocks a complete success payload');
select throws_ok(format('select pg_temp.op(%L,''finish'',%L)',:'et',:'failed_body'::jsonb||patch),
 '55000','stale_environment_operation','revoked finish rejects '||reason)
 from (values
 ('unknown outcome','{"status":"unknown"}'::jsonb),
 ('deployment','{"deployment":{}}'::jsonb),
 ('gateway even if null','{"gateway":null}'::jsonb),
 ('claim input',jsonb_build_object('gitCommitSha',repeat('a',40))),
 ('unknown field','{"extra":true}'::jsonb),
 ('wrong app',jsonb_build_object('appId',:'b')),
 ('wrong environment',jsonb_build_object('environmentId',:'ea')),
 ('wrong operation',jsonb_build_object('operationId',gen_random_uuid())),
 ('wrong generation','{"generation":"999"}'::jsonb),
 ('wrong token','{"token":"wrong"}'::jsonb),
 ('wrong revision',jsonb_build_object('revision',repeat('c',40))),
 ('wrong request hash',jsonb_build_object('requestHash',repeat('d',64))),
 ('wrong attemptId',jsonb_build_object('attemptId',gen_random_uuid())),
 ('wrong attempt',jsonb_build_object('attempt',gen_random_uuid()))
 ) invalid(reason,patch);
select throws_ok(format('select pg_temp.op(%L,''finish'',%L)',:'et',:'failed_body'::jsonb-'attempt'),
 '55000','stale_environment_operation','attempt is required');
select ok((select state='deploying' and lease_until is null and finished_at is null
 from amux.app_environment_operations where id=:'oid'),'unproven outcomes keep the claim locked');
select lives_ok(:'failed_sql','trusted failed finish closes the revoked claim');
select to_jsonb(o) operation_before,to_jsonb(d) deployment_before
 from amux.app_environment_operations o join amux.app_environment_deployments d on d.id=o.attempt_id
 where o.id=:'oid' \gset
select lives_ok(:'failed_sql','identical failed finish is idempotent');
select throws_ok(format('select pg_temp.op(%L,''finish'',%L)',:'et',:'failed_body'::jsonb||
 jsonb_build_object('requestHash',repeat('d',64))),'55000','stale_environment_operation','changed failure replay denied');
select ok((select o.state='failed' and o.finished_at is not null and d.status='failed' and d.finished_at is not null
 and o.snapshot->>'configRevision'=:'et_config' and d.config_ref=:'et_config'
 and to_jsonb(o)=:'operation_before'::jsonb and to_jsonb(d)=:'deployment_before'::jsonb
 from amux.app_environment_operations o join amux.app_environment_deployments d on d.id=o.attempt_id
 where o.id=:'oid'),'operation and deployment remain terminal without replay writes');
select ok((select current_deployment_id is null from amux.app_environments where id=:'et'),'failure never promotes the attempt');
select ok((select revoked_at is not null and current_request is null and confirmed_request is null
 from amux.app_api_environment_edges where id=:'edge'),'failure cannot reactivate the revoked edge');
select is((select to_jsonb(e) from amux.app_environments e where id=:'ea'),:'sibling_before'::jsonb,'sibling environment unchanged');
select ok(exists(select from amux.app_api_environment_edges where id=:'second_edge' and revoked_at is null),
 'failed finish preserves the other live edge');
select ok(amux.drain_environment_operations(:'a',gen_random_uuid()),'drain succeeds after trusted failed finish');
rollback to post_claim;
release savepoint post_claim;
select throws_ok(replace(:'success_sql',:'material'::jsonb->>'identityDigest','stale'),
 '55000','b1_evidence_required','stale identities roll back the whole successful finish');
select lives_ok(:'success_sql','seal and finish scoped deployment');
select is(amux.environment_release_status(:'admin',:'a',:'et')#>>'{deploymentReceipt,attemptId}',
 :'f'::jsonb->>'attemptId','B2 returns the committed scoped receipt');
select lives_ok(:'success_sql','same scoped success is idempotent');
select lives_ok(format('select pg_temp.op(%L,''replay'',%L)',:'et',jsonb_build_object(
 'token',:'f'::jsonb->>'token','requestHash',repeat('b',64))),'replay succeeds after pin');
select is(amux.environment_release_status(:'admin',:'a',:'et')#>>'{deploymentReceipt,releaseId}',
 :'rid','B2 replay retains release receipt');
savepoint drift;
update amux.app_environments set binding_revision=binding_revision+1 where id=:'et';
select throws_ok(:'success_sql','55000','stale_environment_operation','later binding drift prevents replay');
select ok(not amux.environment_release_status(:'admin',:'a',:'et') ? 'deploymentReceipt','B2 suppresses proof on drift');
rollback to drift;
select is((select current_deployment_id from amux.app_environments where id=:'et'),(:'f'::jsonb->>'attemptId')::uuid,'current deployment proved');
select is((select generation from amux.app_environments where id=:'ea'),0::bigint,'sibling generation unchanged');
select ok(not amux.app_api_b1_scope_allowed(:'a',:'et','deploy',:'oid'),'terminal operation denied');
-- Bind a new provider operation to the current peer evidence.
select jsonb_set(jsonb_set(jsonb_set(:'body','{sourcePin,appId}',to_jsonb(:'b'::uuid)),
 '{sourcePin,appEnvironmentId}',to_jsonb(:'eb'::uuid)),
 '{sourcePin,bindingRevision}',:'scope'::jsonb->'targetBindingRevision')||
 jsonb_build_object('expectedRevision',:'scope'::jsonb->>'targetRevision','attemptId',gen_random_uuid()) provider_body \gset
select format('select amux.begin_environment_release(%L,%L,%L,%L)',:'admin',:'b',:'eb',:'provider_body') provider_sql \gset
select throws_ok(:'provider_sql','PT409','snapshot_stale','second operation invalidates old provider revision');
select jsonb_set(:'provider_body','{expectedRevision}',amux.read_environment_snapshot(:'actor',:'b',:'eb')->'revision') provider_body \gset
select format('select amux.begin_environment_release(%L,%L,%L,%L)',:'admin',:'b',:'eb',:'provider_body') provider_sql \gset
select throws_ok(:'provider_sql','PT409','invalid_source_pin','revision alone cannot refresh an old source pin');
select jsonb_set(:'provider_body','{sourcePin,bindingRevision}',amux.read_environment_snapshot(:'actor',:'b',:'eb')->'bindingRevision') provider_body \gset
select format('select amux.begin_environment_release(%L,%L,%L,%L)',:'admin',:'b',:'eb',:'provider_body') provider_sql \gset
select lives_ok(:'provider_sql','provider independently confirms after caller finished');
select amux.operation_fence(o) pf from amux.app_environment_operations o where environment_id=:'eb' \gset
select amux.environment_operation(:'admin',:'b',:'eb','upload',:'pf'::jsonb||
 jsonb_build_object('gitCommitSha',repeat('a',40),'archiveAttemptId',:'pf'::jsonb->>'attemptId'));
select amux.environment_operation(:'admin',:'b',:'eb','uploaded',:'pf'::jsonb||
 '{"fc_function_name":"receipt-b","fc_region":"cn-hangzhou"}') provider_uploaded \gset
select amux.seal_release(:'admin',:'b',:'eb',:'pf',
 jsonb_set(:'manifest','{source}',:'provider_body'::jsonb->'sourcePin')||
 jsonb_build_object('artifact',pg_temp.b1_joint_zip(:'b',:'eb',(:'pf'::jsonb->>'attemptId')::uuid)),null) provider_release \gset
select amux.pin_environment_address(:'eb','123','cn-hangzhou','receipt-b',null,(:'pf'::jsonb->>'generation')::bigint);
select :'pf'::jsonb||jsonb_build_object('gitCommitSha',repeat('a',40),'revision',repeat('a',40),'requestHash',repeat('b',64)) pc \gset
insert into amux.app_api_scoped_key_jobs(gateway_environment_id,team_id,app_id,app_environment_id,
 reservation_id,generation,binding_revision,key_id,public_key_pem)
 select :'env',:'team',:'b',:'eb',:'provider',generation,binding_revision,'prod','fixture-public-key'
 from amux.app_environments where id=:'eb';
select amux.environment_operation(:'admin',:'b',:'eb','claim',:'pc'::jsonb||'{"b1Enabled":true}') provider_claimed \gset
select amux.app_api_b1_material((:'pf'::jsonb->>'operationId')::uuid) provider_material \gset
select amux.environment_operation(:'admin',:'b',:'eb','finish',:'pc'::jsonb||jsonb_build_object('status','succeeded',
 'gateway',jsonb_build_object('releaseId',:'provider_material'::jsonb->>'releaseId',
 'identityDigest',:'provider_material'::jsonb->>'identityDigest','recovery',null,
 'receipt',jsonb_build_object('deployMarker',repeat('b',32),'functionId','receipt-b','artifactKind','fc-zip-checksum',
 'artifactIdentity',:'provider_material'::jsonb#>>'{manifest,artifact,crc64}')),
 'deployment',jsonb_build_object('runtime','zip','fc_endpoint','https://provider.cn-hangzhou-vpc.fcapp.run','fc_status','live','git_commit_sha',repeat('a',40)),
 'functionBinding','{"name":"receipt-b","id":"receipt-b","triggerId":"http-receipt-b","account":"123","region":"cn-hangzhou"}'::jsonb)) provider_finished \gset
select is((select count(*) from amux.app_environments where (id,current_deployment_id) in
 ((:'et'::uuid,(:'f'::jsonb->>'attemptId')::uuid),(:'eb'::uuid,(:'pf'::jsonb->>'attemptId')::uuid))),
 2::bigint,'both serial deployments remain current');
select throws_ok(format('select pg_temp.op(%L,''begin'',%L)',:'et',
 jsonb_build_object('kind','undeploy','idempotencyKey','off','expectedRevision',:'scope'::jsonb->>'callerRevision')),
 '55000','lifecycle_conflict','legacy associations still block undeploy');
-- Simulate the separate placement-only topology in the disposable fixture.
delete from amux.app_environment_gateways;
select pg_temp.op(:'et','begin',jsonb_build_object('kind','undeploy','idempotencyKey','off',
 'expectedRevision',pg_temp.op(:'et','read','{}')->>'revision')) off_fence \gset
select is((select reservation_id from amux.app_api_scoped_withdrawals where operation_id=(:'off_fence'::jsonb->>'operationId')::uuid),
 :'caller'::uuid,'normal placement undeploy captures this exact caller before retirement');
select is((amux.app_api_environment_identity(:'env',:'a',:'ea','caller')).reservation_id,:'sibling'::uuid,
 'initial environment retains its live caller identity on the same gateway');
select * from finish();
rollback;
