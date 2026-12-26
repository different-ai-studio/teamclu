-- Full current migration-chain pgTAP coverage. Run on an isolated local database.
-- Native PG17/PGlite fixtures additionally execute the actual canonical CTE,
-- projection/lifecycle SQL and two-session races without requiring pgTAP.
begin;
select no_plan();
select ok(has_function_privilege('service_role','amux.app_api_stage_one_put_route(uuid,uuid,uuid,uuid,integer,jsonb,text,uuid[])','execute'),'service owns verified-user mutation');
select ok(not has_function_privilege('authenticated','amux.app_api_stage_one_put_route(uuid,uuid,uuid,uuid,integer,jsonb,text,uuid[])','execute'),'authenticated cannot replace verified user');
select ok(not has_function_privilege('anon','amux.app_api_stage_one_list_routes(uuid,uuid,uuid)','execute'),'anonymous cannot list');
select ok(not has_function_privilege('authenticated','amux.app_access_for_user(uuid,uuid)','execute'),'explicit-user helper is private');
select ok(has_function_privilege('authenticated','amux.caller_app_access(uuid)','execute'),'existing caller wrapper remains executable');
select ok(not has_table_privilege('service_role','amux.app_api_stage_one_routes','UPDATE'),'service cannot skip transaction RPC');
select is((select count(*)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='amux' and relname in ('app_api_stage_one_routes','app_api_stage_one_route_callers','app_api_stage_one_idempotency') and relrowsecurity),3,'all direct-grant relations enable RLS');

insert into public.orgs(id,name) values ('00000000-0000-0000-0099-000000000001','Stage1 local A'),('00000000-0000-0000-0099-000000000002','Stage1 local B');
insert into auth.users(id,email,aud,role,instance_id) values
 ('00000000-0000-0000-0099-000000000201','stage1-admin@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000'),
 ('00000000-0000-0000-0099-000000000202','stage1-reader@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.teams(id,slug,name,oid) values
 ('00000000-0000-0000-0099-000000000001','stage1-local-a','Stage1 local A','00000000-0000-0000-0099-000000000001'),
 ('00000000-0000-0000-0099-000000000002','stage1-local-b','Stage1 local B','00000000-0000-0000-0099-000000000002');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values
 ('00000000-0000-0000-0099-000000000401','00000000-0000-0000-0099-000000000001','member','00000000-0000-0000-0099-000000000201','Stage1 admin'),
 ('00000000-0000-0000-0099-000000000402','00000000-0000-0000-0099-000000000002','member','00000000-0000-0000-0099-000000000202','Stage1 other');
insert into amux.members(id,status) values ('00000000-0000-0000-0099-000000000401','active'),('00000000-0000-0000-0099-000000000402','active');
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,app_code,fc_status,fc_endpoint) values
 ('00000000-0000-0000-0099-000000000011','00000000-0000-0000-0099-000000000001','00000000-0000-0000-0099-000000000401','Stage1 A','stage1-local-a','static_web','00000000-0000-0000-0099-000000000001','a-7m2q9vx4n8p3','live','https://fixture.invalid'),
 ('00000000-0000-0000-0099-000000000012','00000000-0000-0000-0099-000000000001','00000000-0000-0000-0099-000000000401','Stage1 B','stage1-local-b','static_web','00000000-0000-0000-0099-000000000001','a-7m2q9vx4n8p4','live','https://fixture.invalid'),
 ('00000000-0000-0000-0099-000000000021','00000000-0000-0000-0099-000000000002','00000000-0000-0000-0099-000000000402','Stage1 X','stage1-local-x','static_web','00000000-0000-0000-0099-000000000002','a-7m2q9vx4n8p5','live','https://fixture.invalid');
insert into amux.app_api_environments(id,name) values ('00000000-0000-0000-0099-000000000101','stage1-local-pgtap');
create function pg_temp.stage_put(p_user uuid default '00000000-0000-0000-0099-000000000201',p_version integer default 0,p_key text default 'one',p_input jsonb default '{"method":"GET","path":"/internal/api/v1/items","callerAppIds":["00000000-0000-0000-0099-000000000011"],"enabled":true}',p_allowlist uuid[] default null) returns jsonb language sql as $$
 select amux.app_api_stage_one_put_route(p_user,'00000000-0000-0000-0099-000000000101','00000000-0000-0000-0099-000000000012','00000000-0000-0000-0099-000000000301',p_version,p_input,p_key,p_allowlist);
$$;
select throws_ok($$select pg_temp.stage_put('00000000-0000-0000-0099-000000000202')$$,'PT403','app_api_forbidden','stage_one_requires_current_provider_admin');
select throws_ok($$select pg_temp.stage_put(p_input:='{"method":"GET","path":"/internal/api/v1/items","callerAppIds":["00000000-0000-0000-0099-000000000021"],"enabled":true}')$$,'PT403','app_api_forbidden','stage_one_rejects_cross_team');
select is((select count(*)::int from amux.app_api_jobs where environment_id='00000000-0000-0000-0099-000000000101'),0,'denials create no jobs');
select is(pg_temp.stage_put()->>'state','pending','desired state does not fabricate applied enforcement');
select is(pg_temp.stage_put()->'riskCodes','["publication_pending"]'::jsonb,'replay exposes disconnected publication');
select is((select generation from amux.app_api_environments where id='00000000-0000-0000-0099-000000000101'),1::bigint,'idempotent retry preserves generation');
select throws_ok($$select pg_temp.stage_put(p_version:=1,p_key:='qa-disable',
 p_input:='{"method":"GET","path":"/internal/api/v1/items","callerAppIds":[],"enabled":false}',
 p_allowlist:='{00000000-0000-0000-0099-000000000012}')$$,'PT404','app_api_not_found',
 'a QA mutation cannot remove a pre-existing grant for an App outside scope');
select is((select count(*)::int from amux.app_api_stage_one_route_callers where route_id='00000000-0000-0000-0099-000000000301'),1,'mixed-scope denial preserves the grant');
select is(pg_temp.stage_put(p_allowlist:='{00000000-0000-0000-0099-000000000011,00000000-0000-0000-0099-000000000012}')->>'state','pending','fully in-scope replay succeeds');
select throws_ok($$select pg_temp.stage_put(p_key:='stale')$$,'PT409','app_api_version_conflict','stage_one_conflicting_version_is_409');
select throws_ok($$select pg_temp.stage_put(p_input:='{"method":"POST","path":"/internal/api/v1/items","callerAppIds":["00000000-0000-0000-0099-000000000011"],"enabled":true}')$$,'PT409','app_api_idempotency_conflict','same key different request conflicts');
select throws_ok($$select pg_temp.stage_put(p_version:=1,p_key:='path',p_input:='{"method":"GET","path":"/internal/api/v1/a/../b","callerAppIds":[],"enabled":false}')$$,'PT422','app_api_invalid_input','dot path denied');
select throws_ok($$insert into amux.app_api_stage_one_route_callers values('00000000-0000-0000-0099-000000000301','00000000-0000-0000-0099-000000000001','00000000-0000-0000-0099-000000000021')$$,'23503',null,'composite FK denies cross-team binding');
-- Exercise management GET separately from the immutable PUT receipt.
create function pg_temp.stage_get() returns jsonb language sql as $$
 select amux.app_api_stage_one_list_routes('00000000-0000-0000-0099-000000000201',
   '00000000-0000-0000-0099-000000000012','00000000-0000-0000-0099-000000000101')->0;
$$;
create function pg_temp.stage_prepare() returns amux.app_api_jobs language plpgsql as $$
declare j amux.app_api_jobs;
begin
 select * into strict j from amux.app_api_stage_one_publisher_direct_claim('00000000-0000-0000-0099-000000000101',60);
 perform amux.app_api_stage_one_publisher_snapshot(j.environment_id,j.id,j.generation,j.lease_token);
 perform amux.app_api_stage_one_publisher_prepare(j.environment_id,j.id,j.generation,j.lease_token,repeat('a',64));
 return j;
end $$;
select ok((select amux.app_api_stage_one_publisher_finish(environment_id,id,generation,lease_token,false,null,'SIGNING_KEY_UNAVAILABLE')
 from pg_temp.stage_prepare()),'record a failed job');
select ok(pg_temp.stage_get() @> '{"state":"failed","riskCodes":["publication_failed"],"errorCode":"PUBLISH_FAILED","appliedGeneration":null}',
 'GET reports a safe failure without publisher diagnostics');
update amux.app_api_jobs set publisher_retry_at=now() where environment_id='00000000-0000-0000-0099-000000000101';
create temporary table ack as select * from pg_temp.stage_prepare();
select is(pg_temp.stage_get()->>'state','pending','retry clears stale failure');
create function pg_temp.stage_ack(routes jsonb) returns boolean language sql as $$
 select amux.app_api_stage_one_publisher_direct_finish(environment_id,id,generation,lease_token,true,repeat('a',64),null,routes)
 from ack;
$$;
create temporary table evidence as select jsonb_build_array(jsonb_build_object(
 'targetAppId',r->'targetAppId','method',r->'method','path',r->'path','callerAppIds',r->'callerAppIds')) routes
 from pg_temp.stage_get() r;
select throws_ok($$select pg_temp.stage_ack(routes||routes) from evidence$$,'23505',null,'duplicate route evidence rejected');
select is(pg_temp.stage_get()->>'state','pending','invalid evidence rolls back ACK');
select ok((select pg_temp.stage_ack(routes) from evidence),'direct ACK records actual verified routes');
select ok((select pg_temp.stage_ack(routes) from evidence),'exact ACK replay succeeds');
select ok(not pg_temp.stage_ack('[]'),'conflicting replay cannot replace evidence');
select ok(pg_temp.stage_get() @> '{"state":"applied","appliedGeneration":1,"errorCode":null}'
 and pg_temp.stage_get()->'riskCodes'='[]','exact publication confirmed');
select is(pg_temp.stage_put()->>'state','pending','PUT replay preserves the original receipt');
update amux.app_api_gateway_releases set snapshot_hash=repeat('b',64) where job_id in (select id from ack);
select is(pg_temp.stage_get()->>'state','pending','wrong hash cannot confirm a release');
update amux.app_api_gateway_releases set snapshot_hash=repeat('a',64) where job_id in (select id from ack);
-- Actual current lifecycle procedure invalidates the caller route in its transaction.
select lives_ok($$select amux.begin_app_lifecycle('00000000-0000-0000-0099-000000000011','undeploy',null)$$,'old uninstall procedure still starts');
select is((select enabled from amux.app_api_stage_one_routes where id='00000000-0000-0000-0099-000000000301'),false,'stage_one_app_delete_and_undeploy_invalidates_routes');
select is((select generation from amux.app_api_environments where id='00000000-0000-0000-0099-000000000101'),2::bigint,'one invalidation generation');
select is((select count(*)::int from amux.app_api_jobs where environment_id='00000000-0000-0000-0099-000000000101' and state='queued'),1,'one replacement reconcile job');
select is(pg_temp.stage_get()->>'state','pending','new generation invalidates former confirmation');
truncate ack;
insert into ack select * from pg_temp.stage_prepare();
select ok(pg_temp.stage_ack('[]'),'empty publication confirms withdrawal');
select ok(pg_temp.stage_get() @> '{"state":"disabled","appliedGeneration":2,"errorCode":null}','disabled after confirmed withdrawal');
select is(pg_temp.stage_put(p_version:=2,p_key:='re-enable')->>'state','pending','new desired grant');
truncate ack;
insert into ack select * from pg_temp.stage_prepare();
select ok((select pg_temp.stage_ack(jsonb_set(routes,'{0,callerAppIds}','["00000000-0000-0000-0099-000000000022"]')) from evidence),
 'record divergent verified callers');
select ok(pg_temp.stage_get() @> '{"state":"failed","riskCodes":["publication_failed"],"errorCode":"ROUTE_NOT_PUBLISHED","appliedGeneration":null}',
 'caller mismatch never reports applied');
select is(pg_temp.stage_put(p_version:=3,p_key:='filtered')->>'state','pending','next desired grant');
truncate ack;
insert into ack select * from pg_temp.stage_prepare();
select ok(pg_temp.stage_ack('[]'),'publication filtered out desired route');
select is(pg_temp.stage_get()->>'errorCode','ROUTE_NOT_PUBLISHED','filtered route is missing');
select is(pg_temp.stage_put(p_version:=4,p_key:='old')->>'state','pending','old publisher generation');
truncate ack;
insert into ack select * from pg_temp.stage_prepare();
select ok((select amux.app_api_stage_one_publisher_finish(environment_id,id,generation,lease_token,true,repeat('a',64),null)
 from ack),'old publisher ACK');
select ok(not (select pg_temp.stage_ack(routes) from evidence),'replay cannot backfill a legacy ACK');
select is(pg_temp.stage_get()->>'state','pending','legacy ACK cannot prove publication');
-- Current provider identity must be checked before the original replay receipt.
update amux.apps set created_by_user_id='00000000-0000-0000-0099-000000000202' where id='00000000-0000-0000-0099-000000000012';
select throws_ok($$select pg_temp.stage_put()$$,'PT403','app_api_forbidden','revoked admin cannot replay');
select * from finish();
rollback;
