begin;
select no_plan();
\i fixtures/app_api_catalog.sql
\set other '00000000-0000-0010-0000-000000000022'
\set stranger '00000000-0000-0010-0000-000000000029'
\set c '00000000-0000-0010-0000-000000000013'
\set member '00000000-0000-0010-0000-000000000202'
insert into amux.teams(id,slug,name,oid) values (:'other','remote-team','Remote team',:'team');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values
 ('00000000-0000-0010-0000-000000000403',:'other','member',:'admin','Other team');
insert into amux.members(id,status) values ('00000000-0000-0010-0000-000000000403','active');
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,app_code,fc_status)
 values(:'stranger',:'other','00000000-0000-0010-0000-000000000403','Remote','remote','static_web',:'team','a-7m2q9vx4n8p5','live');
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,app_code,fc_status)
 select ('00000000-0000-0010-0000-0000000000'||n)::uuid,:'team','00000000-0000-0010-0000-000000000401',
 'extra-'||n,'extra-'||n,'static_web',:'team','a-7m2q9vx4n8'||substr('abcdefghi',n-12,1)||'8','live'
 from generate_series(13,20) n;
\i fixtures/app_api_grant_route.sql
create function pg_temp.status() returns jsonb language sql as $$
 select amux.app_api_default_list_routes('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000012',
 '00000000-0000-0010-0000-000000000101')->0;
$$;
select ok(not has_function_privilege('authenticated','amux.app_api_default_put_route(uuid,uuid,uuid,uuid,integer,jsonb,text,jsonb)','execute'),'no unverified actor');
select throws_ok(format('select pg_temp.grant_route(0,''one'',array[%L,%L]::uuid[])',:'a',:'stranger'),'PT403',null,'mixed team batch denied');
select throws_ok(format('select pg_temp.grant_route(0,''one'',array[%L]::uuid[],true,%L)',:'a',:'member'),'PT403',null,'member cannot authorize');
select throws_ok(format('select pg_temp.grant_route(1,''one'',array[%L]::uuid[])',:'a'),'PT409',null,'stale version');
select is((select count(*) from amux.app_api_enrollments),0::bigint,'denials create no roles');
select ok(not amux.app_api_default_allowed(:'env',:'a'),'no implicit deployment');
select is(pg_temp.grant_route(0,'one',array[:'a'::uuid])->>'state','pending','first save');
select is(pg_temp.grant_route(0,'one',array[:'a'::uuid])->>'version','1','identical retry');
select is((select count(*) from amux.app_api_key_jobs),1::bigint,'one job per provider');
select is((select count(*) from amux.app_api_callers),1::bigint,'one caller');
select is(pg_temp.status()->>'preparationState','waiting_key','key needed');
select is(pg_temp.status()->'effectiveCallerAppIds','[]'::jsonb,'no implied grant');
select ok(amux.app_api_default_allowed(:'env',:'a'),'caller deployment enrolled');
select ok(not amux.app_api_default_allowed(gen_random_uuid(),:'a'),'wrong environment');
savepoint replay_scope;
update amux.members set status='disabled' where id='00000000-0000-0010-0000-000000000401';
select throws_ok(format('select pg_temp.grant_route(0,''one'',array[%L]::uuid[])',:'a'),'PT403',null,'admin lost membership before replay');
rollback to replay_scope;
savepoint other_org;
update amux.teams set oid=null where id=:'team';
select throws_ok(format('select pg_temp.grant_route(0,''one'',array[%L]::uuid[])',:'a'),'PT404',null,'retired org cannot replay');
rollback to other_org;
savepoint cancel;
select is(pg_temp.grant_route(1,'off',array[:'a'::uuid],false)->>'state','pending','withdrawal awaits ACK');
select is((select count(*) from amux.app_api_key_jobs),0::bigint,'last dependency cancels unclaimed work');
select is((select count(*) from amux.app_secrets where app_id=:'a'),1::bigint,'audit identity preserved');
select throws_ok(format('select pg_temp.grant_route(0,''one'',array[%L]::uuid[])',:'a'),'PT409',null,'retired intent cannot replay');
rollback to cancel;
savepoint many;
select is((select count(pg_temp.grant_route(0,id::text,array[:'a'::uuid],true,:'admin',id)) from amux.apps
 where slug in ('extra-13','extra-14','extra-15','extra-16','extra-17','extra-18','extra-19')),7::bigint,'admit fifth through eighth');
select is((select count(*) from amux.app_api_callers),1::bigint,'different providers share a caller');
select throws_ok(format('select pg_temp.grant_route(0,''overflow'',array[%L]::uuid[],true,%L,%L)',:'a',:'admin',
 '00000000-0000-0010-0000-000000000020'),'PT409','app_api_provider_limit','reject overload before provisioning');
rollback to many;
insert into amux.app_api_writer_scope values(session_user,:'env');
select app_api_writer.app_api_key_claim('writer',30) job \gset
savepoint key_failure;
select ok(app_api_writer.app_api_key_fail((:'job'::jsonb->>'jobId')::uuid,(:'job'::jsonb->>'lease')::uuid,
 'KEY_CAPACITY'),'capacity error');
select is(pg_temp.status()->>'preparationErrorCode','KEY_CAPACITY','expose preparation failure without diagnostics');
rollback to key_failure;
savepoint lease;
select pg_temp.grant_route(1,'off',array[:'a'::uuid],false)->>'state';
update amux.app_api_key_jobs set lease_until=now()-interval '10 seconds';
select is(app_api_writer.app_api_key_claim('late',30),null::jsonb,'lost lease not reclaimable after last dependency retired');
rollback to lease;
select ok(app_api_writer.app_api_key_complete((:'job'::jsonb->>'jobId')::uuid,(:'job'::jsonb->>'lease')::uuid,
 E'-----BEGIN PUBLIC KEY-----\nU1BLSQ==\n-----END PUBLIC KEY-----\n',repeat('w',43)),'writer commits key');
select is(amux.app_api_default_readiness_candidates(:'env')#>>'{0,appId}',:'b','projection is discoverable');
\i fixtures/app_api_confirm.sql
select ok(pg_temp.confirm(null,'unverified'),'projection');
select is(pg_temp.status()->>'preparationState','waiting_deploy','no automatic deployment');
\i fixtures/app_api_deploy.sql
select is(pg_temp.status()->>'preparationState','verifying','roles survive deployment');
select pg_temp.catalog('draft',pg_temp.draft(0,'diagnose')) d \gset
select pg_temp.catalog('publish',pg_temp.publish(:'d'));
select id op from amux.app_api_operations where app_id=:'b' and path='/internal/api/v1/items' \gset
create temp view diagnosis as select amux.app_api_diagnose(:'admin',:'a',:'op',:'env') as evidence;
-- Synthetic reconstruction of the observed generation pairs. The historical
-- sample did not identify which job or readiness check caused the failure.
savepoint sequence_replay;
update amux.app_api_environments set generation=159 where id=:'env';
select pg_temp.grant_route(1,'replay',array[:'a'::uuid]);
create function pg_temp.publish_snapshot(routes jsonb) returns bigint language plpgsql as $$
declare j amux.app_api_jobs;
begin
 select * into strict j from amux.app_api_stage_one_publisher_direct_claim('00000000-0000-0010-0000-000000000101',60);
 perform amux.app_api_stage_one_publisher_snapshot(j.environment_id,j.id,j.generation,j.lease_token);
 perform amux.app_api_stage_one_publisher_prepare(j.environment_id,j.id,j.generation,j.lease_token,repeat('a',64));
 if not amux.app_api_stage_one_publisher_direct_finish(j.environment_id,j.id,j.generation,j.lease_token,
   true,repeat('a',64),null,routes) then raise exception 'missing ACK'; end if;
 return j.generation;
end $$;
select (amux.app_api_enqueue(:'env',:'a','first')).generation;
select (amux.app_api_enqueue(:'env',:'b','second')).generation;
select is(pg_temp.publish_snapshot('[]'),162::bigint,'empty snapshot while verifying');
select ok((select evidence @> '{"desiredGeneration":160,"appliedGeneration":162,"effective":false,
 "publicationState":"pending","guardStatus":"unverified","preparationState":"verifying"}' from diagnosis),
 'empty ACK does not confirm a desired grant');
select (amux.app_api_enqueue(:'env',:'a','third')).generation;
select is(pg_temp.publish_snapshot('[]'),163::bigint,'next empty ACK');
select ok(pg_temp.confirm(:'attempt'),'provider ready for generation 164');
create temp table failed_attempt as select * from amux.app_api_stage_one_publisher_direct_claim(:'env',60);
select ok((select amux.app_api_stage_one_publisher_finish(environment_id,id,generation,lease_token,false,null,'PUBLISH_FAILED')
 from failed_attempt),'record real retry schedule');
select ok((select evidence @> '{"desiredGeneration":160,"appliedGeneration":163,"effective":false,
 "publicationState":"retrying","preparationState":"publishing","guardStatus":"probe_passed","observedAt":null}' from diagnosis),
 'retry evidence takes precedence over a stale empty ACK');
update amux.app_api_jobs set publisher_retry_at=clock_timestamp()-interval '1 second'
 where environment_id=:'env' and generation=164;
savepoint reclaimed;
select generation from amux.app_api_stage_one_publisher_direct_claim(:'env',60);
select is((select evidence->>'publicationState' from diagnosis),'retrying','reclaimed retry keeps failure count');
rollback to reclaimed;
select is(pg_temp.publish_snapshot(jsonb_build_array(jsonb_build_object('method','GET','path','/internal/api/v1/items',
 'targetAppId',:'b','callerAppIds',jsonb_build_array(:'a')))),164::bigint,'retry succeeds');
select ok((select evidence @> jsonb_build_object('desiredGeneration',160,'appliedGeneration',164,
 'publicationState','confirmed','effective',true,'observedAt',acknowledged_at)
 from diagnosis,amux.app_api_gateway_releases where generation=164 and environment_id=:'env'),'timestamp from matching ACK');
select pg_temp.grant_route(2,'withdraw-replay',array[]::uuid[],false);
select ok((select evidence @> '{"desiredGeneration":165,"publicationState":"pending","effective":null,"observedAt":null}'
 from diagnosis),'withdrawal pending');
select is(pg_temp.publish_snapshot('[]'),165::bigint,'withdrawal ACK');
select ok((select evidence @> '{"publicationState":"confirmed","effective":false,"appliedGeneration":165}'
 from diagnosis),'verified withdrawal');
rollback to sequence_replay;
savepoint risk;
select ok(pg_temp.confirm(:'attempt','unverified','guard_unverified'),'failed negative probe');
select amux.app_api_default_enrollment_action(:'env',:'b',:'admin','provider','risk','acknowledge_guard_risk',
 (select version from amux.app_api_enrollments where app_id=:'b' and role='provider'),:'attempt');
select ok(pg_temp.confirm(:'attempt','risk_accepted'),'explicit risk accepted');
select is((select evidence->>'guardStatus' from diagnosis),'risk_accepted','risk is distinct from probe success');
rollback to risk;
select ok(pg_temp.confirm(:'attempt'),'ready');
select is(pg_temp.status()->>'preparationState','publishing','no implicit ACK');
select is(pg_temp.grant_route(1,'more',array[:'a'::uuid,:'c'::uuid])->>'version','2','add pending caller');
select is(amux.app_api_registry(:'env',null)#>'{0,callerAppIds}',jsonb_build_array(:'a'),'only ready callers in snapshot');
create temp table pub as select * from amux.app_api_stage_one_publisher_direct_claim(:'env',60);
select ok((select amux.app_api_stage_one_publisher_snapshot(environment_id,id,generation,lease_token) is not null from pub),'snapshot');
select ok((select amux.app_api_stage_one_publisher_prepare(environment_id,id,generation,lease_token,repeat('e',64)) from pub),'prepare');
select ok((select amux.app_api_stage_one_publisher_direct_finish(environment_id,id,generation,lease_token,true,repeat('e',64),null,
 jsonb_build_array(jsonb_build_object('method','GET','path','/internal/api/v1/items','targetAppId',:'b','callerAppIds',jsonb_build_array(:'a')))) from pub),'ACK');
select is(pg_temp.status()->'effectiveCallerAppIds',jsonb_build_array(:'a'),'only ACKed caller');
select is(amux.app_api_diagnose(:'admin',:'a',:'op',:'env')->>'effective','true','matching caller in partial ACK');
select ok((select evidence @> '{"publicationState":"confirmed","guardStatus":"probe_passed"}'
 and position(:'c' in evidence::text)=0 from diagnosis),'no other caller in partial ACK');
select is(pg_temp.status()->>'preparationState','partial','partial ACK');
savepoint changed_attempt;
update amux.apps set deploy_attempt_id=gen_random_uuid(),deploy_token='guard-preflight' where id=:'b';
select is((select evidence->'guardStatus' from diagnosis),'null'::jsonb,
 'active preflight suspends probe evidence');
select ok(amux.cancel_app_deploy_preflight(:'b','guard-preflight'),'cancel provider preflight');
select is((select evidence->>'guardStatus' from diagnosis),'probe_passed',
 'cancelled reservation preserves the current committed provider proof');
rollback to changed_attempt;
savepoint withdrawal;
select pg_temp.grant_route(2,'withdraw',array[]::uuid[],false)->>'state';
select is(pg_temp.status()->>'state','pending','old ACK cannot prove withdrawal');
select is(amux.app_api_diagnose(:'admin',:'a',:'op',:'env')->'effective','null'::jsonb,'withdrawal not confirmed');
truncate pub;
insert into pub select * from amux.app_api_stage_one_publisher_direct_claim(:'env',60);
select ok((select amux.app_api_stage_one_publisher_snapshot(environment_id,id,generation,lease_token) is not null from pub),'withdrawal snapshot');
select ok((select amux.app_api_stage_one_publisher_prepare(environment_id,id,generation,lease_token,repeat('c',64)) from pub),'withdrawal prepare');
select ok((select amux.app_api_stage_one_publisher_direct_finish(environment_id,id,generation,lease_token,true,repeat('c',64),null,'[]') from pub),'empty ACK');
select is(amux.app_api_diagnose(:'admin',:'a',:'op',:'env')->>'effective','false','withdrawal confirmed');
select (amux.app_api_enqueue(:'env',:'c','other')).generation;
select is(pg_temp.status()->>'state','disabled','unrelated enqueue preserves verified withdrawal');
update amux.app_api_jobs set state='failed',stage_one_publisher_owned=true where state='queued';
select ok((select pg_temp.status() @> jsonb_build_object('state','disabled','preparationState','disabled',
 'appliedGeneration',generation,'riskCodes','[]'::jsonb,'errorCode',null) from pub),'unrelated failure preserves withdrawal proof');
savepoint residue;
insert into amux.app_api_direct_routes(environment_id,generation,target_app_id,method,path,callers_hash)
 select environment_id,generation,:'b','GET','/internal/api/v1/items',sha256('stale') from pub;
select isnt(pg_temp.status()->>'state','disabled','matching direct route blocks withdrawal confirmation');
rollback to residue;
update amux.app_api_environments set direct_write_hash=sha256('unknown'),direct_write_started_at=now() where id=:'env';
select isnt(pg_temp.status()->>'state','disabled','uncertain Admin write blocks withdrawal confirmation');
select is(amux.app_api_diagnose(:'admin',:'a',:'op',:'env')->'effective','null'::jsonb,'pending write invalidates caller proof');
select ok((select evidence @> '{"publicationState":"unknown","observedAt":null}' from diagnosis),'uncertain write invalidates evidence');
rollback to withdrawal;
savepoint full_ack;
select pg_temp.grant_route(2,'only-a',array[:'a'::uuid])->>'state';
truncate pub;
insert into pub select * from amux.app_api_stage_one_publisher_direct_claim(:'env',60);
select ok((select amux.app_api_stage_one_publisher_snapshot(environment_id,id,generation,lease_token) is not null from pub),'full snapshot');
select ok((select amux.app_api_stage_one_publisher_prepare(environment_id,id,generation,lease_token,repeat('b',64)) from pub),'full prepare');
select ok((select amux.app_api_stage_one_publisher_direct_finish(environment_id,id,generation,lease_token,true,repeat('b',64),null,
 jsonb_build_array(jsonb_build_object('method','GET','path','/internal/api/v1/items','targetAppId',:'b','callerAppIds',jsonb_build_array(:'a')))) from pub),'full ACK');
select is(pg_temp.status()->>'preparationState','ready','all authorized callers verified');
select (amux.app_api_enqueue(:'env',:'c','unrelated')).generation;
select is(pg_temp.status()->>'preparationState','ready','unrelated enqueue preserves verified ACK');
update amux.app_api_jobs set state='failed' where state='queued';
select is(pg_temp.status()->'effectiveCallerAppIds',jsonb_build_array(:'a'),'unrelated failure preserves verified caller');
select is((select evidence->>'publicationState' from diagnosis),'confirmed','unrelated failure does not invalidate ACK');
select pg_temp.grant_route(3,'again',array[:'a'::uuid])->>'state';
select is(pg_temp.status()->>'state','pending','same payload resubmission cannot inherit prior generation');
rollback to full_ack;
savepoint attempt;
insert into receipt_test_attempts select 'replace',pg_temp.stage_start(:'a','00000000-0000-0010-0000-000000000305','replace'),
 '00000000-0000-0010-0000-000000000305','replace';
select pg_temp.stage_finish('replace')->>'fc_status';
select is(pg_temp.status()->'effectiveCallerAppIds','[]'::jsonb,'new deployed attempt even with same revision fences old ACK');
select ok((select evidence @> '{"effective":null,"observedAt":null,"publicationState":"pending"}' from diagnosis),'new attempt needs fresh ACK');
select is(amux.app_api_registry(:'env',null)#>'{0,callerAppIds}',jsonb_build_array(:'a'),'new caller attempt eligible without another PUT');
select is((select count(*) from amux.app_api_jobs where state='queued'),1::bigint,'caller finalize enqueues reconciliation');
rollback to attempt;
savepoint drift;
update amux.app_secrets set ciphertext='rotated' where app_id=:'a';
select is(pg_temp.status()->'effectiveCallerAppIds','[]'::jsonb,'drift invalidates ACK');
select ok((select evidence->>'publicationState'<>'confirmed' and evidence->>'observedAt' is null from diagnosis),'credential drift fences ACK');
rollback to drift;
savepoint uninstall;
update amux.apps set fc_status='uninstalled' where id=:'a';
select is(pg_temp.status()->'callerAppIds',jsonb_build_array(:'c'),'uninstall withdraws just A');
rollback to uninstall;
savepoint redeploy;
insert into receipt_test_attempts select 'next',pg_temp.stage_start(:'b','00000000-0000-0010-0000-000000000303','next'),
 '00000000-0000-0010-0000-000000000303','next';
select is(pg_temp.status()->'effectiveCallerAppIds','[]'::jsonb,'deployment pauses grant');
select is((select evidence->'guardStatus' from diagnosis),'null'::jsonb,'pending deployment invalidates prior probe');
select pg_temp.stage_finish('next','b')->>'fc_status';
select ok(not pg_temp.confirm(:'attempt'),'old proof rejected');
select is((select evidence->>'guardStatus' from diagnosis),'unverified','no stale guard proof after deployment');
select ok(pg_temp.confirm('00000000-0000-0010-0000-000000000303'),'fresh proof');
select is(amux.app_api_registry(:'env',null)#>'{0,callerAppIds}',jsonb_build_array(:'a'),'normal redeploy retains grant');
rollback to redeploy;
savepoint relink;
insert into receipt_test_attempts select 'late',pg_temp.stage_start(:'b','00000000-0000-0010-0000-000000000304','late'),
 '00000000-0000-0010-0000-000000000304','late';
delete from amux.app_links where app_id=:'b';
select throws_ok($$select pg_temp.stage_finish('late','b')$$,'PT409',null,'retired installation cannot acknowledge an in-flight deployment');
rollback to relink;
select pg_temp.grant_route(2,'narrow',array[:'c'::uuid])->>'state';
select is(amux.app_api_registry(:'env',null),'[]'::jsonb,'narrow without waiting for C');
select ok(pg_temp.confirm(:'attempt'),'late proof retry');
select is(amux.app_api_registry(:'env',null),'[]'::jsonb,'late proof cannot restore A');
select is(amux.app_api_default_enrollment_action(:'env',:'c',:'admin','caller','stop','suspend',1,null)#>>'{caller,state}','suspended','stop C');
select throws_ok(format('select pg_temp.grant_route(4,''retry'',array[%L]::uuid[])',:'c'),'PT409','app_api_not_ready','no implicit resume');
select * from finish();
rollback;
