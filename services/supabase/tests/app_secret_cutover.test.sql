begin;
select no_plan();
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_1b.sql
insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem) values
 (:'env',:'team',:'b',:'b'||'-v1',E'-----BEGIN PUBLIC KEY-----\nU1BLSQ==\n-----END PUBLIC KEY-----');
\i fixtures/app_api_deploy.sql
select pg_temp.enroll('provider','import')->>'appId';
\i fixtures/app_api_confirm.sql
select ok(pg_temp.confirm(:'attempt'),'imported provider ready');
select amux.app_api_registry_put_route(:'admin',:'env',:'b',gen_random_uuid(),0,
 jsonb_build_object('method','GET','path','/internal/api/v1/items','callerAppIds',jsonb_build_array(:'a'),'enabled',true),
 'grant',null,:'teams')->>'state';
create temp table pub as select * from amux.app_api_stage_one_publisher_direct_claim(:'env',60);
select ok((select amux.app_api_stage_one_publisher_snapshot(environment_id,id,generation,lease_token) is not null from pub),'snapshot');
select ok((select amux.app_api_stage_one_publisher_prepare(environment_id,id,generation,lease_token,repeat('e',64)) from pub),'prepare');
select ok((select amux.app_api_stage_one_publisher_direct_finish(environment_id,id,generation,lease_token,true,repeat('e',64),null,
 jsonb_build_array(jsonb_build_object('method','GET','path','/internal/api/v1/items','targetAppId',:'b','callerAppIds',jsonb_build_array(:'a')))) from pub),'ACK');
insert into amux.app_secrets(app_id,kind,ciphertext)
 select :'a',k,gen_random_uuid()::text from unnest(array['storage_token','oauth_client_secret']) k;
create function pg_temp.switch() returns text language sql as $$
 select pg_temp.cutover(true,pg_temp.secret_check_id())
$$;
select throws_ok('select pg_temp.switch()','55000','a1_incomplete','creation off');
update amux.app_environment_creation set enabled=true;
select throws_ok('select pg_temp.switch()','55000','a1_incomplete','no initial environments');
insert into amux.app_environments(app_id,name) values(:'a','initial') returning id ea \gset
insert into amux.app_environments(app_id,name) values(:'b','initial') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
select amux.stage_api_environment_edges(array[:'a'::uuid,:'b']);
select throws_ok('select pg_temp.switch()','55000','invalid_secret','unbound V1');
select amux.backfill_app_secret_bindings();
select deployed_attempt_id live_attempt from amux.app_api_callers where app_id=:'a' \gset
insert into amux.app_environment_deployments(id,environment_id,source_ref,idempotency_key,status,verified_at)
 values(amux.shadow_deployment_id(:'a',:'live_attempt'),:'ea',:'live_attempt','shadow:'||:'live_attempt','succeeded',now());
update amux.app_environments set current_deployment_id=amux.shadow_deployment_id(:'a',:'live_attempt') where id=:'ea';
savepoint receipt;
update amux.app_api_callers set deployed_attempt_id=null;
select throws_ok('select pg_temp.switch()','55000','invalid_caller','historical deployed caller without an attempt');
rollback to receipt;
delete from amux.app_api_stage_one_deploy_receipts where attempt_id=:'live_attempt';
select throws_ok('select pg_temp.switch()','55000','invalid_caller','missing stage one receipt');
rollback to receipt;
select pg_temp.secret_check_id() stale_revision \gset
update amux.app_api_callers set deployed_app_revision=repeat('d',40);
select isnt(pg_temp.secret_check_id(),:'stale_revision','batch binds the App revision even with an unchanged attempt');
select throws_ok('select pg_temp.switch()','55000','invalid_caller','caller revision differs from App');
rollback to receipt;
update amux.app_api_callers set deployed_attempt_id=null;
select pg_temp.secret_check_id() historical \gset
update amux.app_api_callers set deployed_revision=null,deployed_app_revision=null;
select throws_ok(format('select pg_temp.cutover(true,%L)',:'historical'),'55000','preflight_changed','late historical ACK change without an attempt');
rollback to receipt;
select pg_temp.secret_check_id() stale_caller \gset
update amux.app_api_callers set deployed_revision=null,deployed_app_revision=null;
select throws_ok(format('select pg_temp.cutover(true,%L)',:'stale_caller'),'55000','preflight_changed','late ACK removal');
rollback to receipt;
update amux.app_environment_deployments set source_ref=gen_random_uuid()::text where environment_id=:'ea';
select throws_ok('select pg_temp.switch()','55000','invalid_caller','shadow attempt drift');
rollback to receipt;
insert into amux.app_environment_deployments(id,environment_id,generation,source_ref,idempotency_key,status,verified_at)
 select attempt_id,:'ea',1,build_revision,attempt_id::text,'succeeded',now() from amux.app_api_stage_one_deploy_receipts
 where attempt_id=:'live_attempt';
update amux.app_environments set current_deployment_id=:'live_attempt',generation=1 where id=:'ea';
savepoint native;
insert into amux.app_api_environments(name) values('idle') returning id idle \gset
select id from amux.app_api_ensure_caller(:'idle',:'a','idle',gen_random_uuid()::text);
select is(pg_temp.switch(),'enabled','native current receipt and second idle gateway');
rollback to native;
select gen_random_uuid() retry \gset
insert into amux.app_environment_deployments(id,environment_id,generation,source_ref,idempotency_key,status,verified_at)
 select :'retry',:'ea',2,build_revision,:'retry','succeeded',now() from amux.app_api_stage_one_deploy_receipts
 where attempt_id=:'live_attempt';
update amux.app_environments set current_deployment_id=:'retry',generation=2 where id=:'ea';
select throws_ok('select pg_temp.switch()','55000','invalid_caller','matching old credentials do not prove a new attempt');
rollback to receipt;
select throws_ok('select pg_temp.cutover(null,pg_temp.secret_check_id())','55000','writers_not_drained','explicit drain');
select throws_ok('select pg_temp.cutover(true,null)','55000','preflight_changed','missing preflight');
select pg_temp.secret_check_id() stale \gset
update amux.app_secrets set ciphertext=gen_random_uuid()::text where kind='storage_token';
select throws_ok(format('select pg_temp.cutover(true,%L)',:'stale'),'55000','preflight_changed','late legacy writer');
savepoint invalid;
alter table amux.app_api_callers disable trigger bind_caller_secret;
update amux.app_api_callers set secret_id=null;
select throws_ok('select pg_temp.switch()','55000','invalid_caller','missing reference');
rollback to invalid;
alter table amux.app_secrets disable trigger bind_legacy_app_secret;
update amux.app_secrets set app_environment_id=:'ea' where kind='oauth_client_secret';
select throws_ok('select pg_temp.switch()','55000','invalid_secret','wrong application scope');
rollback to invalid;
insert into amux.app_secrets(app_id,kind,ciphertext) values(:'a','unknown',gen_random_uuid()::text);
select throws_ok('select pg_temp.switch()','55000','invalid_secret','unclassified V1');
rollback to invalid;
insert into amux.app_cron_jobs(app_id,name,schedule_expr,next_run_at,enabled) values(:'a','job','* * * * *',now(),true);
select throws_ok('select pg_temp.switch()','55000','unsigned_cron','no key for enabled job');
rollback to invalid;
create temp table original as select c.id,c.username,s.id sid,s.updated_at,
 sha256(convert_to(amux.app_api_stage_one_publisher_source(:'env',2147483647)::text,'UTF8')) fingerprint
 from amux.app_api_callers c join amux.app_secrets s on c.secret_id=s.id;
savepoint dry;
select is(pg_temp.switch(),'enabled','full DDL');
rollback to dry;
select ok((select not enabled from amux.app_secret_mode) and exists(select from pg_constraint
 where conrelid='amux.app_api_callers'::regclass and conname='app_api_callers_app_id_secret_kind_fkey'),'rollback restores legacy FK and mode');
select is(pg_temp.switch(),'enabled','retry after rollback');
select is(pg_temp.switch(),'already_enabled','idempotent');
select ok(exists(select from original o join amux.app_api_callers c using(id) join amux.app_secrets s on c.secret_id=s.id
 where o.username=c.username and o.sid=s.id and s.encryption_version=1 and s.updated_at=o.updated_at
 and o.fingerprint=sha256(convert_to(amux.app_api_stage_one_publisher_source(:'env',2147483647)::text,'UTF8')))
 and exists(select from amux.app_api_stage_one_routes where enabled),'authorized source unchanged');
select ok(not has_function_privilege('service_role','amux.backfill_app_secret_bindings()','execute')
 and not has_table_privilege('authenticated','amux.app_secrets','select')
 and not has_table_privilege('service_role','amux.app_secret_mode','update'),'privileges stay restricted');
select throws_ok('delete from amux.app_secrets where kind like ''app_api_caller:%''','23503',null,'RESTRICT');
select throws_ok('delete from amux.app_api_callers','55000',null,'no direct detach');
select throws_ok(format('delete from amux.apps where id=%L',:'a'),'55000','gateway_not_withdrawn','live grant blocks deletion');
select throws_ok('update amux.app_secrets set ciphertext=gen_random_uuid()::text','23514',null,'V1 immutable');
select throws_ok(format('insert into amux.app_secrets(app_id,kind,ciphertext) values(%L,''action_token'',gen_random_uuid()::text)',:'a'),
 '23514',null,'no implicit V1');
select throws_ok(format('select amux.app_api_ensure_caller(%L,%L,''old'',null)',:'env',:'a'),
 '23514','legacy_caller_disabled','old RPC');
set local role service_role;
update amux.app_secrets set encryption_version=2,credential_revision=2,ciphertext=gen_random_uuid()::text
 where kind='oauth_client_secret';
select id reused from amux.app_api_ensure_caller_v2(:'env',:'a',:'ea','v2',gen_random_uuid(),gen_random_uuid()::text) \gset
reset role;
select is(:'reused'::uuid,(select id from original),'reuse old caller');
select throws_ok('update amux.app_secrets set ciphertext=gen_random_uuid()::text where kind=''oauth_client_secret''',
 '23514',null,'replacement requires fresh revision');
savepoint multi;
insert into amux.app_environments(app_id,name) values(:'b','test-only') returning id other \gset
insert into amux.app_secrets(app_id,app_environment_id,kind,ciphertext,encryption_version)
 select :'b',id,'action_token',gen_random_uuid()::text,2 from amux.app_environments where app_id=:'b';
select is((select count(*) from amux.app_secrets where kind='action_token'),2::bigint,'same kind across two environments');
select throws_ok(format('insert into amux.app_secrets(app_id,app_environment_id,kind,ciphertext,encryption_version)
 values(%L,%L,''action_token'',gen_random_uuid()::text,2)',:'b',:'other'),'23505',null,'no duplicate within scope');
update amux.app_secrets set revoked_at=now() where app_environment_id=:'other';
select throws_ok('update amux.app_secrets set revoked_at=null where revoked_at is not null','23514',null,'revocation permanent');
select throws_ok(format('delete from amux.app_secrets where app_environment_id=%L',:'other'),
 '55000',null,'cannot silently replace revoked runtime credential');
rollback to multi;
insert into amux.apps(team_id,created_by_actor_id,name,slug,type,org_id)
 select team_id,created_by_actor_id,'Delete','delete-a2','static_web',org_id from amux.apps where id=:'a'
 returning id victim \gset
select amux.initial_app_environment(:'victim') ev \gset
insert into amux.app_api_environments(name) values('withdrawn') returning id gateway \gset
set local role service_role;
select id issued from amux.app_api_ensure_caller_v2(:'gateway',:'victim',:'ev','issue',gen_random_uuid(),gen_random_uuid()::text) \gset
select amux.begin_app_lifecycle(:'victim','delete')->>'id' as del \gset
reset role;
update amux.app_lifecycle_operations set status='running',in_flight=true where id=:'del';
select generation from amux.app_api_enqueue(:'gateway',:'victim','withdraw');
select throws_ok(format('delete from amux.apps where id=%L',:'victim'),'55000','gateway_not_withdrawn','wait for previous gateway change');
create temp table pending as select * from amux.app_api_stage_one_publisher_direct_claim(:'gateway',60);
select ok((select amux.app_api_stage_one_publisher_snapshot(environment_id,id,generation,lease_token) is not null from pending),'withdrawn snapshot');
select ok((select amux.app_api_stage_one_publisher_prepare(environment_id,id,generation,lease_token,repeat('e',64)) from pending),'withdrawn prepare');
select ok((select amux.app_api_stage_one_publisher_direct_finish(environment_id,id,generation,lease_token,true,
 repeat('e',64),null,'[]') from pending),'applied withdrawal');
savepoint lost_ack;
delete from amux.app_api_gateway_releases where environment_id=:'gateway';
select throws_ok(format('delete from amux.apps where id=%L',:'victim'),'55000','gateway_not_withdrawn','counter alone cannot prove withdrawal');
rollback to lost_ack;
delete from amux.apps where id=:'victim';
select ok(not exists(select from amux.app_secrets where app_id=:'victim')
 and not exists(select from amux.app_api_callers where id=:'issued')
 and exists(select from amux.app_api_audit_events where app_id=:'victim' and event_code='APP_DELETED'),
 'pre-withdrawn app cleanup preserves invalidation audit');
select * from finish();
rollback;
