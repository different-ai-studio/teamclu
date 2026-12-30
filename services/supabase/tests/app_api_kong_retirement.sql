begin;
select no_plan();
\i fixtures/app_api_1b.sql
select ok(pg_temp.enroll('caller','first',case when (select enabled from amux.app_secret_mode where singleton)
 then 'v2:'||jsonb_build_object('secretId',gen_random_uuid(),'appEnvironmentId',amux.initial_app_environment(:'b'),
   'ciphertext',gen_random_uuid())::text else 'test-sealed' end) is not null,'active caller enrolled');
select throws_ok($$insert into amux.app_api_environments(id,name,kong_retired_at) values(gen_random_uuid(),'invalid',now())$$,
 'PT409','app_api_gateway_not_drained','cannot insert a retired gateway');
select gen_random_uuid() other \gset
insert into amux.app_api_environments(id,name) values (:'other','still running');
insert into amux.app_api_jobs(environment_id,team_id,app_id,generation,state)
 select id,:'team',:'b',1,'succeeded' from amux.app_api_environments where id in (:'env',:'other');
update amux.app_api_environments set generation=1,applied_generation=1 where id in (:'env',:'other');
select format('update amux.app_api_environments set kong_retired_at=now() where id=%L',:'env') retire \gset
select throws_ok(:'retire','PT409','app_api_lifecycle_not_ready','must install lifecycle before retirement');
\i ../manual/hangzhou-dev/app-api-kong-lifecycle.sql
\i ../manual/hangzhou-dev/app-api-kong-lifecycle.sql
savepoint pending;
update amux.app_api_environments set direct_write_hash=decode(repeat('a',64),'hex'),direct_write_started_at=now() where id=:'env';
select throws_ok(:'retire','PT409','app_api_gateway_not_drained','unknown write cannot be hidden');
rollback to pending;
savepoint pending;
update amux.app_api_environments set generation=2 where id=:'env';
select throws_ok(:'retire','PT409','app_api_gateway_not_drained','do not retire before real withdrawal');
rollback to pending;
savepoint pending;
update amux.app_api_jobs set state='queued' where environment_id=:'env';
select throws_ok(:'retire','PT409','app_api_gateway_not_drained','pending jobs cannot be hidden');
rollback to pending;
savepoint pending;
insert into amux.app_api_stage_one_routes(id,environment_id,team_id,target_app_id,method,path,enabled,version,desired_generation,created_by,updated_by)
 values(gen_random_uuid(),:'env',:'team',:'b','GET','/internal/api/v1/items',true,1,1,:'admin',:'admin');
select throws_ok(:'retire','PT409','app_api_gateway_not_drained','active route cannot be retired');
rollback to pending;
savepoint pending;
select pg_temp.enroll('provider','pending');
select throws_ok(:'retire','PT409','app_api_gateway_not_drained','pending signing jobs block retirement');
rollback to pending;
update amux.app_api_enrollments set state='suspended' where environment_id=:'env' and role='caller';
:retire;
select throws_ok(format('update amux.app_api_environments set kong_retired_at=null where id=%L',:'env'),
 'PT409','app_api_gateway_retired','no silent reactivation');
select throws_ok(format('update amux.app_api_jobs set state=''queued'' where environment_id=%L',:'env'),
 'PT409','app_api_gateway_retired','terminal jobs cannot be revived');
select throws_ok($$select pg_temp.enroll('provider','new-key')$$,'PT409','app_api_gateway_retired','no new writer jobs');
select throws_ok(format('insert into amux.app_api_scoped_key_jobs(gateway_environment_id) values(%L)',:'env'),
 'PT409','app_api_gateway_retired','no scoped key job can enter the queue');
set local role service_role;
select throws_ok(format('select amux.app_api_default_enrollment_action(%L,%L,%L,''caller'',''retry-retired'',''retry'',1,null)',:'env',:'b',:'admin'),
 'PT409','app_api_gateway_retired','a retry without a queue job cannot revive a retired caller');
select throws_ok(format('select amux.app_api_default_put_route(%L,%L,%L,%L,0,%L,%L,%L)',:'admin',:'env',:'b',gen_random_uuid(),
 '{"method":"GET","path":"/internal/api/v1/items","callerAppIds":[],"enabled":false}','legacy-route','{}'),
 'PT409','app_api_gateway_retired','disabled PUT rolls back instead of orphaning a job');
select throws_ok(format('select amux.app_api_default_enrollment_action(%L,%L,%L,''caller'',''stop'',''suspend'',1,null)',:'env',:'b',:'admin'),
 'PT409','app_api_gateway_retired','manual suspension cannot report a phantom withdrawal');
reset role;
select is((select state from amux.app_api_enrollments where environment_id=:'env' and role='caller'),'suspended','retry rolled back');
select is((select count(*) from amux.app_api_stage_one_routes where environment_id=:'env'),0::bigint,'no route created');
update amux.app_api_callers set deployed_revision=1,deployed_app_revision='old' where environment_id=:'env';
select amux.begin_app_lifecycle(:'b','undeploy')->>'id' op \gset
select is((select fc_status from amux.apps where id=:'b'),'uninstalling','normal undeploy runs the lifecycle trigger');
select is((select generation from amux.app_api_environments where id=:'env'),1::bigint,'retired generation stable');
select is((select count(*) from amux.app_api_jobs where environment_id=:'env'),1::bigint,'no new job, retain history');
select is((select state from amux.app_api_jobs where environment_id=:'env'),'succeeded','history unchanged');
select ok(exists(select from amux.app_api_callers where environment_id=:'env' and deployed_revision is null),'invalidate obsolete deployment evidence');
select ok(exists(select from amux.app_api_audit_events where environment_id=:'env' and event_code='APP_INVALIDATED'),'audit retained');
select ok(exists(select from amux.app_api_jobs where environment_id=:'other' and generation=2 and state='queued'),'other gateway still withdraws');
select is((select count(*) from amux.app_api_apig_jobs),0::bigint,'no APIG side effects');
select lives_ok(format('select amux.app_api_retire_installation(%L,%L)',:'b',:'team'),'uninstallation remains possible');
select is((select count(*) from amux.app_api_jobs where environment_id=:'env'),1::bigint,'no uninstall queue for retired gateway');
select * from finish();
rollback;
