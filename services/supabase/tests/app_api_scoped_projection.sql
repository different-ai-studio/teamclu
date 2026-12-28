begin;
select no_plan();
select has_function('amux','app_api_scoped_manifest',array['uuid','bigint'],'trusted observer can obtain first challenges');
\i fixtures/app_api_catalog.sql
\set actor '00000000-0000-0010-0000-000000000401'
\set path '/internal/api/v1/items'
select pg_temp.catalog('draft',pg_temp.draft(0,'edge')) draft \gset
select pg_temp.catalog('publish',pg_temp.publish(:'draft'));
select id op from amux.app_api_operations where app_id=:'b' and path=:'path' \gset
\set name_a 'Test'
\set name_b 'Prod'
\i fixtures/app_api_scoped_initial.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','Prod','main'),(:'b','Test','main');
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(:'env',:'a',:'ea','gateway.test'),(:'env',:'b',:'eb','gateway.test');
select amux.app_api_bootstrap_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',
 array[:'env']::uuid[],array[:'env']::uuid[]) scope \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'scope',gen_random_uuid()) edge \gset
select generation g0 from amux.app_api_environments where id=:'env' \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'scope',:'edge');
select is((select generation from amux.app_api_environments where id=:'env'),:'g0'::bigint,'idempotent grant never bumps the gateway');
select ok(exists(select from amux.app_api_jobs where environment_id=:'env' and generation=:'g0' and state='queued' and scoped_required),
 'scoped intent enqueues the shared gateway even before credentials');
select is(amux.app_api_scoped_manifest(:'env',:'g0'),'[]'::jsonb,'undeployed intent cannot route');
select amux.app_api_issue_environment_caller(:'env',:'a',:'ea',0,gen_random_uuid(),gen_random_uuid(),'fixture') rid \gset
-- Simulate the writer completion. PEM parsing is exercised in app_api_scoped_key_jobs.
insert into amux.app_api_scoped_key_jobs(gateway_environment_id,team_id,app_id,app_environment_id,reservation_id,
 generation,binding_revision,lease,lease_until,public_key_pem)
 select :'env',:'team',app_id,id,gen_random_uuid(),generation,binding_revision,gen_random_uuid(),
 clock_timestamp()+interval '60 seconds','fixture public key' from amux.app_environments where id=:'eb'
 returning id key_job,lease key_lease \gset
select amux.app_api_finish_scoped_key(:'key_job',:'key_lease',repeat('p',43));
select generation g1 from amux.app_api_environments where id=:'env' \gset
select ok(:'g1'::bigint>:'g0'::bigint,'identity changes enqueue reconciliation');
update amux.app_environments set generation=1 where id in (:'ea',:'eb');
insert into amux.app_environment_deployments(environment_id,status,generation,source_ref,artifact_digest,verified_at,finished_at)
 select id,'succeeded',generation,'revision','digest',now(),now() from amux.app_environments where id in (:'ea',:'eb');
update amux.app_environments e set current_deployment_id=d.id,latest_attempt_id=d.id
 from amux.app_environment_deployments d where d.environment_id=e.id;
insert into amux.app_environment_operations(app_id,environment_id,generation,kind,actor_id,binding_revision,
 attempt_id,token,request_key,begin_hash,source_ref,state,finished_at)
 select app_id,id,generation,'deploy',:'actor',binding_revision,current_deployment_id,id::text,'key','digest',
 'revision','succeeded',now() from amux.app_environments where id in (:'ea',:'eb');
update amux.app_environment_runtime r set projection=projection||jsonb_build_object('fc_status','live',
 'fc_region','cn-hangzhou','fc_function_name',e.code,'fc_endpoint','https://'||e.code||'.cn-hangzhou-vpc.fcapp.run',
 'deployed_revision','revision') from amux.app_environments e where e.id=r.environment_id and e.id in (:'ea',:'eb');
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
 infra_profile,manager,external_id,generation)
 select e.id,purpose,'123','cn-hangzhou',purpose||':'||ext,a.infra_profile,'platform',ext,e.generation
 from amux.app_environments e join amux.apps a on a.id=e.app_id cross join lateral
 (values ('function_address',e.code),('function','fc-'||e.code),('trigger','http-'||e.code)) b(purpose,ext)
 where e.id in (:'ea',:'eb');
select ok(amux.app_api_scoped_origin(:'env',:'b',:'eb') is null,'missing private mapping');
insert into amux.app_api_scoped_origins(app_environment_id,attempt_id,function_id,trigger_id,upstream_origin)
 select id,current_deployment_id,'fc-'||code,'http-'||code,'https://'||code||'.cn-hangzhou-vpc.fcapp.run'
 from amux.app_environments where id in (:'ea',:'eb');
select generation g from amux.app_api_environments where id=:'env' \gset
select ok(:'g'::bigint>:'g1'::bigint,'serving change queues a new gateway generation');
savepoint no_artifact;
update amux.app_environment_deployments set artifact_digest=null where environment_id=:'ea';
select is(amux.app_api_scoped_manifest(:'env',:'g'),'[]'::jsonb,'missing caller artifact cannot produce a routable challenge');
rollback to no_artifact;
savepoint git_only;
update amux.app_environment_deployments set artifact_digest=null, git_sha=repeat('a',40)
 where environment_id in (:'ea',:'eb');
select amux.app_api_scoped_manifest(:'env',:'g') git_manifest \gset
select is(jsonb_array_length(:'git_manifest'::jsonb),1,'git-only deployments produce a challenge');
select ok(amux.app_api_observe_scoped_deployment((c->>'requestId')::uuid,'provider',
 jsonb_build_object('deploymentId',c->'targetDeploymentId','artifact',c->'targetArtifact',
 'identity',c->'providerIdentity','epoch',c->'targetEpoch')),'git-only provider evidence accepted')
 from (select :'git_manifest'::jsonb->0 c) candidate;
rollback to git_only;
select ok(not has_function_privilege('authenticated','amux.app_api_scoped_manifest(uuid,bigint)','execute')
 and not has_function_privilege('anon','amux.app_api_scoped_challenges(uuid,bigint)','execute')
 and not has_table_privilege('service_role','amux.app_api_scoped_observations','select,update,insert,delete'),
 'private challenge and proof ledger');
set local role service_role;
select amux.app_api_scoped_manifest(:'env',:'g')->0 c \gset
select ok(:'c'::jsonb @> '{"gatewaysReady":false,"deploymentsReady":false}' and
 :'c'::jsonb#>>'{callerSecret,ciphertext}'='fixture' and :'c'::jsonb#>>'{targetPublicKey,thumbprint}'=repeat('p',43),
 'first challenge includes current deployment material without requiring prior ACK');
select :'c'::jsonb->>'requestId' req,
 jsonb_build_object('deploymentId',c->'callerDeploymentId','artifact',c->'callerArtifact','identity',c->'callerIdentity','epoch',c->'callerEpoch') caller,
 jsonb_build_object('deploymentId',c->'targetDeploymentId','artifact',c->'targetArtifact','identity',c->'providerIdentity','epoch',c->'targetEpoch') provider
 from (select :'c'::jsonb c) t \gset
select is(amux.app_api_scoped_manifest(:'env',:'g')->0->>'requestId',:'req','lost response reuses request');
select ok(not amux.app_api_confirm_environment_edge(:'req','gateway',
 amux.app_api_begin_environment_edge(:'actor',:'edge',:'req')),'4B.2 challenge echo cannot bypass observation');
select ok(not amux.app_api_observe_scoped_deployment(:'req','caller',:'c'),'echo rejected');
select ok(not amux.app_api_observe_scoped_deployment(:'req','provider',:'provider'::jsonb||'{"identity":[]}'::jsonb),
 'wrong key proof rejected');
select ok(amux.app_api_observe_scoped_deployment(:'req','caller',:'caller'),'independent caller observation');
select ok(amux.app_api_observe_scoped_deployment(:'req','caller',:'caller'),'caller retry');
select is(amux.app_api_scoped_manifest(:'env',:'g')->0->>'deploymentsReady','false','missing provider');
select id job,lease_token lease from amux.app_api_stage_one_publisher_direct_claim(:'env',60) \gset
select is((select count(*) from amux.app_api_stage_one_publisher_direct_claim(:'env',60)),0::bigint,'single writer');
select ok(amux.app_api_stage_one_publisher_snapshot(:'env',:'job',:'g',:'lease') is not null,'read shared snapshot');
select repeat('a',64) hash \gset
savepoint premature;
select ok(amux.app_api_stage_one_publisher_prepare(:'env',:'job',:'g',:'lease',:'hash'),'prepare before deployment');
select ok(not amux.app_api_observe_scoped_deployment(:'req','provider',:'provider'),'prepared snapshot cannot change in place');
select ok(not amux.app_api_stage_one_publisher_renew(:'env',:'job',:'g',:'lease',60),'late evidence forces new generation');
rollback to premature;
select ok(amux.app_api_observe_scoped_deployment(:'req','provider',:'provider'),'independent provider observation');
select is(amux.app_api_scoped_manifest(:'env',:'g')->0->>'deploymentsReady','true','first publication eligible');
select ok(amux.app_api_stage_one_publisher_prepare(:'env',:'job',:'g',:'lease',:'hash'),'prepare first publication');
select ok(not has_function_privilege('authenticated','amux.app_api_scoped_origin_targets(uuid,bigint,text,uuid)','execute')
 and not has_function_privilege('anon','amux.app_api_scoped_origin_targets(uuid,bigint,text,uuid)','execute'),'private origin renewal');
select is(amux.app_api_scoped_origin_targets(:'env',null,null,null),'[]'::jsonb,'no renewal before ACK');
select is(amux.app_api_scoped_origin_targets(:'env',:'g',:'hash',gen_random_uuid()),'[]'::jsonb,'wrong preparation lease');
select is(amux.app_api_scoped_origin_targets(:'env',:'g',:'hash',:'lease')->0->>'requestId',:'req','preparation matches observed attempt');
select ok(not amux.app_api_environment_edge_ready(:'edge'),'Admin write without readback is not ready');
select jsonb_build_array(jsonb_build_object('requestId',:'req','observedAt',clock_timestamp(),'probe',true)) ack \gset
select ok(not amux.app_api_finish_scoped_projection(:'env',:'g',:'job',:'lease',:'hash','[]','[]'),'missing ACK fails');
select ok(not amux.app_api_finish_scoped_projection(:'env',:'g',:'job',:'lease',:'hash','[]',
 jsonb_set(:'ack','{0,probe}','false')),'missing probe fails');
select ok(not amux.app_api_finish_scoped_projection(:'env',:'g',:'job',:'lease',repeat('b',64),'[]',:'ack'),'wrong digest fails');
select ok(not amux.app_api_finish_scoped_projection(:'env',:'g',:'job',:'lease',:'hash','[]',
 jsonb_set(:'ack','{0,observedAt}',to_jsonb(clock_timestamp()-interval '2 minutes'))),'stale observation');
select ok(not amux.app_api_finish_scoped_projection(:'env',:'g',:'job',:'lease',:'hash','[]',
 :'ack'::jsonb||:'ack'::jsonb),'duplicate cannot cover an extra request');
select ok(not amux.app_api_environment_edge_ready(:'edge'),'no partial confirmation');
reset role;
savepoint mode_change;
update amux.app_api_jobs set lease_until=clock_timestamp() where id=:'job';
select lease_token retry_lease from amux.app_api_stage_one_publisher_direct_claim(:'env',60) \gset
select ok(amux.app_api_stage_one_publisher_snapshot(:'env',:'job',:'g',:'retry_lease') is not null,'read after lost lease');
select ok(not amux.app_api_requeue_scoped_projection(:'env',:'g',:'job',:'lease',repeat('c',64)),'old lease cannot supersede');
select ok(not amux.app_api_requeue_scoped_projection(:'env',:'g',:'job',:'retry_lease',:'hash'),'same digest retries in place');
select ok(amux.app_api_requeue_scoped_projection(:'env',:'g',:'job',:'retry_lease',repeat('c',64)),'mode change gets fresh generation');
select ok(exists(select from amux.app_api_jobs where environment_id=:'env' and generation>:'g'
 and scoped_required and state='queued'),'retry retains scoped withdrawals');
rollback to mode_change;
savepoint expired;
update amux.app_api_jobs set lease_until=clock_timestamp() where id=:'job';
select ok(not amux.app_api_finish_scoped_projection(:'env',:'g',:'job',:'lease',:'hash','[]',:'ack'),'expired lease');
rollback to expired;
savepoint changed;
insert into amux.app_environment_deployments(environment_id,status,generation,source_ref,artifact_digest,verified_at,finished_at)
 values(:'ea','succeeded',2,'revision','digest',now(),now()) returning id next_id \gset
update amux.app_environments set generation=2,current_deployment_id=:'next_id' where id=:'ea';
select ok(not amux.app_api_finish_scoped_projection(:'env',:'g',:'job',:'lease',:'hash','[]',:'ack'),'same artifact new attempt');
rollback to changed;
set local role service_role;
select ok(amux.app_api_finish_scoped_projection(:'env',:'g',:'job',:'lease',:'hash','[]',:'ack'),'full observation committed');
select ok(amux.app_api_finish_scoped_projection(:'env',:'g',:'job',:'lease',:'hash','[]',:'ack'),'lost response safely retried');
select ok(amux.app_api_environment_edge_ready(:'edge'),'all proofs current');
select amux.app_api_scoped_origin_targets(:'env',null,null,null) origins \gset
select ok(jsonb_array_length(:'origins'::jsonb)=1 and :'origins'::jsonb->0 @> jsonb_build_object(
 'targetAppId',:'b','targetAppEnvironmentId',:'eb','attemptId',:'c'::jsonb->>'attemptId',
 'upstreamOrigin',:'c'::jsonb->>'upstreamOrigin','initial',true)
 and :'origins' not like '%ciphertext%', 'renew only ACKed private target without caller secrets');
reset role;
-- A second ACL on the same origin was included in the applied release but
-- has since lost eligibility. It cannot ride the remaining ACL's renewal.
savepoint partial;
insert into amux.app_api_environment_edge_attempts(request_id,edge_id,actor_id,context)
 select gen_random_uuid(),edge_id,actor_id,context from amux.app_api_environment_edge_attempts
 where request_id=:'req' returning request_id extra_req \gset
insert into amux.app_api_scoped_observations(request_id,side,snapshot_hash,serving_origin)
 select :'extra_req',side,snapshot_hash,serving_origin from amux.app_api_scoped_observations
 where request_id=:'req' and side='gateway';
select is(amux.app_api_scoped_origin_targets(:'env',null,null,null),'[]'::jsonb,
 'partial release eligibility cannot renew the shared attempt');
rollback to partial;
savepoint frozen;
update amux.app_environments set frozen=true where id=:'ea';
select ok((select generation>:'g' from amux.app_api_environments where id=:'env'),'freeze enqueues withdrawal');
update amux.app_environments set frozen=false where id=:'ea';
select ok(not amux.app_api_environment_edge_ready(:'edge'),'thaw cannot revive old edge receipts');
select generation fresh_g from amux.app_api_environments where id=:'env' \gset
select isnt(amux.app_api_scoped_manifest(:'env',:'fresh_g')->0->>'requestId',:'req','restoration requires fresh observations');
select ok(not amux.app_api_observe_scoped_deployment(:'req','caller',:'caller'),'stale caller retry denied');
rollback to frozen;
select ok(amux.app_api_revoke_environment_edge(:'actor',:'edge'),'revoke');
select is(amux.app_api_scoped_origin_targets(:'env',null,null,null),'[]'::jsonb,'revocation stops renewal before withdrawal');
select ok(not amux.app_api_finish_scoped_projection(:'env',:'g',:'job',:'lease',:'hash','[]',:'ack'),'late success cannot resurrect');
select ok(exists(select from amux.app_api_jobs where environment_id=:'env' and generation>:'g' and state='queued'),
 'revocation remains queued');
select * from finish();
rollback;
