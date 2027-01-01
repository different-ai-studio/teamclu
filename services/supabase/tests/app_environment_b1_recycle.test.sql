begin;
select no_plan();
select has_function('amux','environment_operation',array['uuid','uuid','uuid','text','jsonb'],'environment operation RPC');
-- B1 race fixture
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
select has_function('amux','environment_recycle',array['uuid','uuid','uuid','text','jsonb'],'private batch RPC');
create function pg_temp.recycle(e uuid, act text default 'delete', confirmation jsonb default '{}') returns jsonb language sql as $$
 select amux.environment_recycle('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',e,act,confirmation)
$$;
select ok(not has_function_privilege('authenticated','amux.environment_recycle(uuid,uuid,uuid,text,jsonb)','execute'),'service only');
select throws_ok(format('select pg_temp.recycle(%L)',:'ea'),'PT409',null,'default refused');
select throws_ok('select pg_temp.recycle(null)','PT409',null,'live sibling blocks whole app');
update amux.app_environment_runtime set projection=projection||'{"fc_status":"not_deployed","fc_endpoint":null,"fc_function_name":null}' where environment_id=:'ea';
select throws_ok(format('select pg_temp.recycle(%L)',:'ea'),'PT409',null,'offline default refused');
select is(amux.environment_recycle(:'admin',:'b',null,'delete','{}'),'{"legacy":true}'::jsonb,'A1 retains deletion protocol');
select throws_ok(format('select amux.environment_recycle(%L,%L,%L,''delete'',''{}'')',:'admin',:'a',:'eb'),'PT404',null,'foreign target');
select throws_ok(format('select amux.environment_recycle(%L,%L,null,''delete'',''{"legacySelector":"ignored"}'')',:'admin',:'a'),'PT400',null,'no legacy selector on sticky apps');
insert into amux.app_forge_repos(app_id,remote_url) values(:'a','https://fixture.invalid/repo.git');
savepoint null_status;
update amux.app_environment_runtime set projection=projection||'{"fc_status":null}' where environment_id=:'ea';
update amux.app_environment_runtime set projection=projection||'{"fc_status":"uninstalled","undeploy_operation":{"status":"succeeded"}}' where environment_id=:'et';
select throws_ok(format('select pg_temp.recycle(%L)',:'ea'),'PT409','default_or_last','unpublished default still cannot be recycled alone');

savepoint residue;
update amux.app_environment_runtime set projection=projection||'{"fc_function_name":"leftover"}' where environment_id=:'ea';
select throws_ok('select pg_temp.recycle(null)','PT409','unverified_residue','null status cannot hide an FC function');
rollback to residue;
insert into amux.app_environment_deployments(environment_id,status,finished_at) values(:'ea','succeeded',now());
select throws_ok('select pg_temp.recycle(null)','PT409','unverified_residue','null status cannot hide a prior successful deployment');
rollback to residue;
insert into amux.app_environment_deployments(environment_id,status) values(:'ea','running');
select throws_ok('select pg_temp.recycle(null)','PT409','runtime_present','null status cannot hide a running deployment');
rollback to residue;
update amux.app_environment_runtime set projection=projection-'fc_status' where environment_id=:'ea';
select throws_ok('select pg_temp.recycle(null)','PT409','uninstall_required','missing status is still unsafe');
rollback to residue;
delete from amux.app_environment_runtime where environment_id=:'ea';
select throws_ok('select pg_temp.recycle(null)','PT409','runtime_present','missing projection is still unsafe');
rollback to residue;

select lives_ok('select pg_temp.recycle(null)','recycle unpublished default with a successfully uninstalled Test');
select is((select prior from amux.app_recycle_batches where app_id=:'a'),
  jsonb_build_object(:'ea','null'::jsonb,:'et','uninstalled'::text),'batch records each original FC status');
select is(pg_temp.recycle(null)->>'lifecycle','recycled','retry accepts the original null in the batch');
select is(pg_temp.recycle(null,'restore')->>'lifecycle','active','restore the mixed batch');
select ok((amux.runtime_app(:'a',:'ea')).fc_status is null and (amux.runtime_app(:'a',:'et')).fc_status='uninstalled',
  'restore leaves both environments offline');
rollback to null_status;

savepoint new_app;
insert into amux.apps(team_id,created_by_actor_id,org_id,name,slug,type)
  values(:'team','00000000-0000-0010-0000-000000000401',:'team','Unpublished','unpublished','static_web') returning id new_app \gset
insert into amux.app_environments(app_id,name,branch) values(:'new_app','test','main');
select ok((select r.projection->'fc_status'='null'::jsonb from amux.apps a join amux.app_environment_runtime r
  on r.environment_id=a.default_environment_id where a.id=:'new_app'),'new default inherits the initial null status');
select is(amux.environment_recycle(:'admin',:'new_app',null,'delete','{}')->>'lifecycle','recycled','new app needs no first deploy');
select is(amux.environment_recycle(:'admin',:'new_app',null,'restore','{}')->>'lifecycle','active','new app restores offline');
rollback to new_app;

savepoint conflicts;
update amux.app_forge_repos set auth_kind='gitea_deploy_key' where app_id=:'a';
select pg_temp.recycle(null) hosted \gset
select throws_ok('select pg_temp.recycle(null,''restore'')','PT409',null,'pending JIT revocation blocks restoration');
select throws_ok(format('select pg_temp.recycle(null,''purge'',%L)',:'hosted'),'PT409',null,'pending JIT revocation blocks purge');
select ok(not amux.confirm_recycle_git_freeze(:'a',gen_random_uuid(),'https://fixture.invalid','41',false),'wrong batch cannot acknowledge');
select ok(amux.confirm_recycle_git_freeze(:'a',(:'hosted'::jsonb->>'operationId')::uuid,'https://fixture.invalid','41',false),'reserve frozen repository');
select ok(amux.confirm_recycle_git_freeze(:'a',(:'hosted'::jsonb->>'operationId')::uuid,'https://fixture.invalid','41',true),'confirmed revocation');
select is(pg_temp.recycle(null,'restore')->>'lifecycle','active','confirmed freeze allows restore');
select is((select git_credential_epoch::text from amux.apps where id=:'a'),:'hosted'::jsonb->>'operationId','restore cannot reset issuance epoch');
rollback to conflicts;
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'a','00000000-0000-0010-0000-000000000402','admin');
select amux.set_app_environment_permission(:'admin',:'a',:'et','00000000-0000-0010-0000-000000000402','read',binding_revision)
 from amux.app_environments where id=:'et';
select throws_ok(format('select amux.environment_recycle(%L,%L,null,''delete'',''{}'')',
 '00000000-0000-0010-0000-000000000202',:'a'),'PT403',null,'application admin requires every environment');
select pg_temp.recycle(:'et');
select throws_ok(format('select amux.environment_recycle(%L,%L,%L,''restore'',''{}'')',
 '00000000-0000-0010-0000-000000000202',:'a',:'et'),'PT403',null,'restore rechecks direct override');
rollback to conflicts;
update amux.apps set default_work_environment_id=:'et' where id=:'a';
select throws_ok(format('select pg_temp.recycle(%L)',:'et'),'PT409',null,'default work reference');
rollback to conflicts;
update amux.app_environments set protected=true where id=:'et';
select throws_ok(format('select pg_temp.recycle(%L)',:'et'),'PT409',null,'protected until C2');
rollback to conflicts;
update amux.app_environment_runtime set projection=projection||'{"fc_status":"uninstalled","undeploy_operation":{"status":"succeeded"}}' where environment_id=:'et';
select is(pg_temp.recycle(:'et')->>'lifecycle','recycled','offline target');
select is(pg_temp.recycle(:'et','restore')->>'lifecycle','active','offline restoration');
select is((amux.runtime_app(:'a',:'et')).fc_status,'uninstalled','no automatic redeploy');
rollback to conflicts;
update amux.apps set default_environment_id=:'et',default_work_environment_id=:'et' where id=:'a';
select pg_temp.recycle(:'ea') initial_batch \gset
select pg_temp.recycle(null);
select pg_temp.recycle(null,'restore');
select is(pg_temp.recycle(:'ea'),:'initial_batch'::jsonb,'recycled initial mapping remains independent');
rollback to conflicts;
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator)
 values(:'et','schema','123','cn-hangzhou','schema:copy');
select throws_ok(format('select pg_temp.recycle(%L)',:'et'),'PT409',null,'unverified Copy schema');
rollback to conflicts;
insert into amux.app_environment_gateways values(:'a',:'et',:'env');
select throws_ok(format('select pg_temp.recycle(%L)',:'et'),'PT409',null,'gateway dependency');
rollback to conflicts;
insert into amux.app_api_confirmations(team_id,environment_id,app_id,agent_user_id,agent_actor_id,
 reviewer_user_id,reviewer_actor_id,action,key,payload_hash,input,preview,digest,expires_at)
 values(:'team',:'env',:'b',gen_random_uuid(),gen_random_uuid(),:'admin',gen_random_uuid(),
 'grant','fixture','fixture','{}',jsonb_build_object('targetAppId',:'a'::text),'fixture',clock_timestamp()+interval '1 hour');
select throws_ok('select pg_temp.recycle(null)','PT409',null,'pending agent confirmation against target');
rollback to conflicts;
insert into amux.app_environment_references(app_id,environment_id,kind,reference_id)
 values(:'a',:'et','path',gen_random_uuid());
select throws_ok(format('select pg_temp.recycle(%L)',:'et'),'PT409',null,'path reference');
update amux.app_environment_references set kind='review';
select throws_ok('select pg_temp.recycle(null)','PT409',null,'pending review');
rollback to conflicts;
select amux.environment_operation(:'admin',:'a',:'et','begin',jsonb_build_object('kind','deploy',
 'expectedRevision',amux.environment_operation(:'admin',:'a',:'et','read','{}')->>'revision',
 'idempotencyKey','one','token','fixture','attemptId',gen_random_uuid(),'revision','abc'));
select throws_ok(format('select pg_temp.recycle(%L)',:'et'),'PT409',null,'pending operation');
select throws_ok('select pg_temp.recycle(null)','PT409',null,'busy application');
rollback to conflicts;
update amux.app_environments set frozen=true where id=:'ea';
select throws_ok(format('select pg_temp.recycle(%L)',:'et'),'PT409',null,'last available environment');
rollback to conflicts;
select pg_temp.recycle(:'et') test_batch \gset
select is((:'test_batch'::jsonb->>'purgeAfter')::timestamptz-(:'test_batch'::jsonb->>'deletedAt')::timestamptz,interval '720 hours','absolute duration');
select is(pg_temp.recycle(:'et'),:'test_batch'::jsonb,'lost receipt retry retains deadline');
select is(amux.effective_environment_role('00000000-0000-0010-0000-000000000401',:'a',:'et'),'none','business access denied');
select pg_temp.recycle(null) app_batch \gset
select throws_ok(format('update amux.app_forge_repos set remote_url=''https://example.invalid'' where app_id=%L',:'a'),'PT409',null,'repository cannot be rebound');
select set_config('request.jwt.claim.sub',:'admin',true);
set local role authenticated;
select is((select count(*) from amux.apps where id=:'a'),0::bigint,'app hidden from creator');
select is((select count(*) from amux.app_forge_repos where app_id=:'a'),0::bigint,'repository hidden from creator');
reset role;
select ok(recycle_batch_id=(:'app_batch'::jsonb->>'operationId')::uuid and default_environment_id=:'ea' and default_work_environment_id=:'ea','repository frozen, defaults preserved') from amux.apps where id=:'a';
select throws_ok(format('select pg_temp.recycle(%L,''restore'')',:'et'),'PT409',null,'app owns freeze');
select is(pg_temp.recycle(null,'restore')->>'lifecycle','active','restore application');
select is(pg_temp.recycle(:'et'),:'test_batch'::jsonb,'earlier batch untouched');
select ok(recycle_batch_id is null,'repository thawed') from amux.apps where id=:'a';
select throws_ok(format('select pg_temp.recycle(%L,''purge'',%L)',:'et',:'app_batch'),'PT409',null,'wrong target');
select is(pg_temp.recycle(:'et','restore')->>'lifecycle','active','restore individual');
select throws_ok(format('select pg_temp.recycle(%L,''purge'',%L)',:'et',:'test_batch'),'PT409',null,'restored batch closed');
select pg_temp.recycle(:'et') new_batch \gset
select throws_ok(format('select pg_temp.recycle(%L,''purge'',%L)',:'et',:'test_batch'),'PT409',null,'stale batch');
update amux.app_environments set binding_revision=binding_revision+1 where id=:'et';
select throws_ok(format('select pg_temp.recycle(%L,''purge'',%L)',:'et',:'new_batch'),'PT409',null,'stale revision');
select pg_temp.recycle(:'et') fresh \gset
savepoint expiry;
update amux.app_recycle_batches set deleted_at=deleted_at-interval '721 hours',purge_after=purge_after-interval '721 hours' where id=(:'fresh'::jsonb->>'operationId')::uuid;
select throws_ok(format('select pg_temp.recycle(%L,''restore'')',:'et'),'PT409',null,'expired');
rollback to expiry;
select is(pg_temp.recycle(:'et','purge',:'fresh')->>'lifecycle','purging','confirmed handoff');
select throws_ok(format('select pg_temp.recycle(%L,''restore'')',:'et'),'PT409',null,'purge owns target');
select ok(name='test' and branch='main' and lifecycle='purging','name and branch retained') from amux.app_environments where id=:'et';
select * from finish();
rollback;
