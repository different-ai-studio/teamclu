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
select is(amux.app_api_registry(:'env',null)#>>'{0,attemptId}',:'attempt','refresh inventory includes deployed attempt');
select is(amux.app_api_registry(:'env',null)#>'{0,callerAppIds}',jsonb_build_array(:'a'),'full caller set');
create function pg_temp.refresh() returns boolean language sql as $$
 select amux.app_api_registry_can_refresh('00000000-0000-0010-0000-000000000101','00000000-0000-0010-0000-000000000012',
 '00000000-0000-0010-0000-000000000302','https://fixture.invalid','a-7m2q9vx4n8p4','{00000000-0000-0010-0000-000000000011}');
$$;
select ok(not pg_temp.refresh(),'unconfirmed target cannot refresh');
create temp table pub as select * from amux.app_api_stage_one_publisher_direct_claim(:'env',60);
select ok((select amux.app_api_stage_one_publisher_snapshot(environment_id,id,generation,lease_token) is not null from pub),'snapshot');
select ok((select amux.app_api_stage_one_publisher_prepare(environment_id,id,generation,lease_token,repeat('e',64)) from pub),'prepare');
savepoint drift;
update amux.app_api_signing_keys set deployed_attempt_id=gen_random_uuid();
select ok(not (select amux.app_api_stage_one_publisher_renew(environment_id,id,generation,lease_token,30) from pub),'attempt drift fences renew');
rollback to drift;
select ok((select amux.app_api_stage_one_publisher_direct_finish(environment_id,id,generation,lease_token,true,repeat('e',64),null,
 jsonb_build_array(jsonb_build_object('method','GET','path','/internal/api/v1/items','targetAppId',:'b','callerAppIds',jsonb_build_array(:'a')))) from pub),'ACK');
select ok(pg_temp.refresh(),'matching proof allows refresh');
select ok(not amux.app_api_registry_can_refresh(:'env',:'b',:'attempt','https://fixture.invalid','a-7m2q9vx4n8p4',
 array[:'a'::uuid,gen_random_uuid()]),'caller superset rejected');
select ok(not amux.app_api_registry_can_refresh(:'env',:'b',:'attempt','https://other.invalid','a-7m2q9vx4n8p4',
 array[:'a'::uuid]),'wrong origin rejected');
select (amux.app_api_enqueue(:'env',:'a','unrelated')).generation;
select ok(pg_temp.refresh(),'unrelated generation preserves target proof');
\i fixtures/app_api_aba.sql
savepoint pending;
update amux.app_api_environments set direct_write_hash=sha256('write'),direct_write_started_at=now();
select ok(not pg_temp.refresh(),'pending Admin mutation blocks renewal');
rollback to pending;
savepoint link;
delete from amux.app_links where app_id=:'a';
select ok(not pg_temp.refresh(),'uninstall withdraws a caller immediately');
insert into amux.app_links(app_id,team_id,created_by_actor_id)
 select id,team_id,created_by_actor_id from amux.apps where id=:'a';
select ok(not pg_temp.refresh(),'relink cannot revive a previous grant');
select is((select count(*) from amux.app_api_enrollments where app_id=:'a'),0::bigint,'relink requires fresh enrollment');
rollback to link;
savepoint credentials;
update amux.app_secrets set ciphertext='rotated' where app_id=:'a';
select ok(not pg_temp.refresh(),'credential drift invalidates proof');
rollback to credentials;
delete from amux.app_api_stage_one_route_callers where caller_app_id=:'a';
select ok(not pg_temp.refresh(),'caller revocation invalidates target');
select * from finish();
rollback;
