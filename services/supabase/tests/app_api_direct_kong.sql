begin;
select no_plan();
insert into amux.app_api_environments(id,name,generation)
values ('00000000-0000-4000-8000-000000000311','direct-kong-test',1);
insert into amux.app_api_jobs(environment_id,team_id,app_id,generation)
values ('00000000-0000-4000-8000-000000000311',gen_random_uuid(),gen_random_uuid(),1);
create temporary table first_owner as select * from amux.app_api_stage_one_publisher_claim(
 '00000000-0000-4000-8000-000000000311','direct-first',60);
select ok((select amux.app_api_stage_one_publisher_begin(environment_id,id,generation,lease_token,
 '00000000-0000-4000-8000-000000000312') from first_owner),'first writer enters');
update amux.app_api_jobs set lease_until=now()-interval '1 minute' where id in (select id from first_owner);
select throws_ok($$select * from amux.app_api_stage_one_publisher_direct_claim('00000000-0000-4000-8000-000000000311',60)$$,'P0001','direct Kong writer unavailable','uncertain writes block no-op ACK');
create temporary table next_owner as select * from amux.app_api_stage_one_publisher_claim(
 '00000000-0000-4000-8000-000000000311','direct-next',60);
select ok(not (select amux.app_api_stage_one_publisher_begin(environment_id,id,generation,lease_token,gen_random_uuid())
 from next_owner),'lease expiry cannot overtake outstanding writes');
select ok(not (select amux.app_api_stage_one_publisher_end(environment_id,id,generation,lease_token,
 '00000000-0000-4000-8000-000000000312') from next_owner),'replacement cannot clear old write');
select ok((select amux.app_api_stage_one_publisher_end(environment_id,id,generation,lease_token,
 '00000000-0000-4000-8000-000000000312') from first_owner),'original response can close its own write');
select ok((select amux.app_api_stage_one_publisher_begin(environment_id,id,generation,lease_token,gen_random_uuid())
 from next_owner),'current lease can write after confirmation');
select ok(not has_function_privilege('authenticated','amux.app_api_stage_one_publisher_begin(uuid,uuid,bigint,uuid,uuid)','execute'),'business users cannot acquire writer');

-- Isolate the normal path from the outstanding mutation above.
insert into amux.app_api_environments(id,name,generation)
values ('00000000-0000-4000-8000-000000000314','direct-replica-test',1);
insert into amux.app_api_jobs(environment_id,team_id,app_id,generation)
values ('00000000-0000-4000-8000-000000000314',gen_random_uuid(),gen_random_uuid(),1);
create temporary table direct_owner as select * from amux.app_api_stage_one_publisher_direct_claim(
 '00000000-0000-4000-8000-000000000314',60);
select is((select lease_owner from direct_owner),'cloud-api-direct-v1','stable deployment identity');
select ok((select amux.app_api_stage_one_publisher_snapshot(environment_id,id,generation,lease_token)
 is not null from direct_owner),'read desired withdrawal');
select ok((select amux.app_api_stage_one_publisher_prepare(environment_id,id,generation,lease_token,repeat('a',64))
 from direct_owner),'prepare the release');
select ok((select amux.app_api_stage_one_publisher_finish(environment_id,id,generation,lease_token,true,repeat('a',64),null)
 from direct_owner),'acknowledge the release');
select is((select count(*) from amux.app_api_stage_one_publisher_direct_claim(
 '00000000-0000-4000-8000-000000000314',60)),0::bigint,'another replica does not replay a successful generation');
select ok(not amux.app_api_stage_one_publisher_can_refresh(
 '00000000-0000-4000-8000-000000000314',gen_random_uuid(),gen_random_uuid()),
 'ACK for empty routes cannot refresh an origin token');
select * from finish();
rollback;
