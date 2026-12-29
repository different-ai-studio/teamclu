-- Publish a second route, finish the Admin write but lose the generation
-- before ACK. Reverting desired state to A must not renew an A+C gateway.
savepoint aba;
\set extra '00000000-0000-0010-0000-000000000650'
select amux.app_api_registry_put_route(:'admin',:'env',:'b',:'extra',0,
 jsonb_build_object('method','GET','path','/internal/api/v1/extra','callerAppIds',jsonb_build_array(:'a'),'enabled',true),
 'add',null,:'teams')->>'state';
create temp table interrupted as select *,gen_random_uuid() mutation from amux.app_api_stage_one_publisher_direct_claim(:'env',60);
select ok((select amux.app_api_stage_one_publisher_snapshot(environment_id,id,generation,lease_token) is not null from interrupted),'new ACL snapshot');
select ok((select amux.app_api_stage_one_publisher_prepare(environment_id,id,generation,lease_token,repeat('b',64)) from interrupted),'new ACL prepared');
select ok((select amux.app_api_stage_one_publisher_begin(environment_id,id,generation,lease_token,mutation) from interrupted),'new ACL Admin mutation starts');
select ok((select amux.app_api_stage_one_publisher_end(environment_id,id,generation,lease_token,mutation) from interrupted),'new ACL Admin mutation ends');
select amux.app_api_registry_put_route(:'admin',:'env',:'b',:'extra',1,
 jsonb_build_object('method','GET','path','/internal/api/v1/extra','callerAppIds','[]'::jsonb,'enabled',false),
 'withdraw',null,:'teams')->>'state';
select ok(not (select amux.app_api_stage_one_publisher_direct_finish(environment_id,id,generation,lease_token,true,
 repeat('b',64),null,'[]') from interrupted),'delayed ACK cannot restore prior proof');
select ok(not pg_temp.refresh(),'ABA cannot revive origin refresh after an unacknowledged Admin write');
rollback to aba;
