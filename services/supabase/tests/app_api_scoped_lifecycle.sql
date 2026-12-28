begin;
select plan(33);
\i fixtures/app_api_catalog.sql
select pg_temp.catalog('draft',pg_temp.draft(0,'first')) draft \gset
select pg_temp.catalog('publish',pg_temp.publish(:'draft'));
select id op from amux.app_api_operations where app_id=:'b' and path='/internal/api/v1/items' \gset
\set name_a 'Test'
\set name_b 'Prod'
\i fixtures/app_api_scoped_initial.sql

-- Legacy FC supplies a fixed A2 secret candidate, never either application
-- environment as an authorization parameter. The gateway is always explicit.
select jsonb_build_object(:'a','v2:'||jsonb_build_object('appEnvironmentId',amux.initial_app_environment(:'a'),
 'secretId',gen_random_uuid(),'ciphertext','sealed')::text) candidates \gset
select format('select amux.app_api_requests(%L,''create'',%L,%L)',:'admin',:'a',
 jsonb_build_object('gatewayEnvironmentId',:'env','targetAppId',:'b','purpose','reports',
 'idempotencyKey','legacy-request','operationIds',jsonb_build_array(:'op'))) request_sql,
 format('select amux.app_api_operation(%L,''grant'',%L,%L,%L)',:'admin',:'b',
 jsonb_build_object('gatewayEnvironmentId',:'env','operationId',:'op','expectedBindingVersion',0,
 'expectedRouteVersion',0,'idempotencyKey','legacy-grant','callerAppId',:'a'),:'candidates') grant_sql,
 format('select amux.app_api_default_put_route(%L,%L,%L,%L,0,%L,%L,%L)',:'admin',:'env',:'b',gen_random_uuid(),
 jsonb_build_object('method','GET','path','/internal/api/v1/items','callerAppIds',array[:'a'],'enabled',true),
 'legacy-route',:'candidates') route_sql \gset

-- Positive controls use identical RPC arguments and leave no prior grants.
savepoint single;
:request_sql;
rollback to single;
:grant_sql;
rollback to single;
:route_sql;
rollback to single;

-- Keep setup outside throws_ok. Only the RPC may satisfy the expected error.
create temporary table legacy_actions as
 select * from (values (:'request_sql','request'),(:'grant_sql','grant'),(:'route_sql','route PUT')) actions(command,label);
create function pg_temp.check_legacy(endpoint text, phase text) returns setof text language sql as $$
 select throws_ok(command,'23514','api_environment_mismatch',
  label||' rejects missing '||endpoint||' environment '||phase)
 from legacy_actions;
$$;

create function pg_temp.no_legacy_writes() returns boolean language sql as $$
select not exists(select from amux.app_api_requests)
 and not exists(select from amux.app_api_stage_one_routes)
 and not exists(select from amux.app_api_callers)
 and not exists(select from amux.app_secrets)
 and not exists(select from amux.app_api_jobs);
$$;

savepoint caller_multi;
insert into amux.app_environments(app_id,name,branch) values(:'a','Other','main') returning id sibling \gset
select is((select default_environment_id from amux.apps where id=:'a'),:'ea'::uuid,'caller with original default');
select * from pg_temp.check_legacy('caller','with original default');
update amux.apps set default_environment_id=:'sibling' where id=:'a';
select is((select default_environment_id from amux.apps where id=:'a'),:'sibling'::uuid,'caller after default switch');
select * from pg_temp.check_legacy('caller','after default switch');
select ok(pg_temp.no_legacy_writes(),'caller rejection leaves no requests, routes, callers, secrets or jobs');
rollback to caller_multi;

insert into amux.app_environments(app_id,name,branch) values(:'b','Test','main') returning id bt \gset
select is((select default_environment_id from amux.apps where id=:'b'),:'eb'::uuid,'provider with original default');
select * from pg_temp.check_legacy('provider','with original default');
update amux.apps set default_environment_id=:'bt' where id=:'b';
select is((select default_environment_id from amux.apps where id=:'b'),:'bt'::uuid,'provider after default switch');
select * from pg_temp.check_legacy('provider','after default switch');
select ok(pg_temp.no_legacy_writes(),'provider rejection leaves no requests, routes, callers, secrets or jobs');

-- Exercise the edge receipt contract with synthetic deployment results.
-- This does not run a B1 worker, roll back a live release or publish to Kong.
\set actor '00000000-0000-0010-0000-000000000401'
\set path '/internal/api/v1/items'
select amux.app_api_bootstrap_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',
 array[:'env']::uuid[],array[:'env']::uuid[]) scope \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'scope',gen_random_uuid()) edge \gset
select amux.app_api_issue_environment_caller(:'env',:'a',:'ea',0,gen_random_uuid(),gen_random_uuid(),'fixture');
select amux.app_api_stage_environment_identity(:'env',:'b',:'eb','provider',null,'prod',repeat('p',43));

create function pg_temp.deploy(e uuid,digest text,success boolean default true) returns uuid language plpgsql as $$
declare attempt uuid;
begin
 insert into amux.app_environment_deployments(environment_id,status,generation,artifact_digest,verified_at,finished_at)
 select id,case when success then 'succeeded' else 'failed' end,generation+1,digest,
  case when success then now() end,now() from amux.app_environments where id=e returning id into attempt;
 update amux.app_environments set generation=generation+1,latest_attempt_id=attempt,
  current_deployment_id=case when success then attempt else current_deployment_id end where id=e;
 return attempt;
end $$;
create function pg_temp.accepted_acks(proof jsonb) returns bigint language sql as $$
 select count(*) filter (where amux.app_api_confirm_environment_edge((proof->>'requestId')::uuid,side,proof))
 from unnest(array['caller','provider','gateway']) side;
$$;

select pg_temp.deploy(:'ea','caller') caller_attempt \gset
select pg_temp.deploy(:'eb','v1') original \gset
select amux.app_api_begin_environment_edge(:'actor',:'edge',gen_random_uuid()) proof1 \gset
select is(pg_temp.accepted_acks(:'proof1'),3::bigint,'initial deployment receives three ACKs');
select pg_temp.deploy(:'bt','test') sibling_attempt \gset
select pg_temp.deploy(:'eb','v2',false);
select ok(amux.app_api_environment_edge_ready(:'edge'),'failed Prod rollout preserves confirmed deployment');
select is(pg_temp.accepted_acks(:'proof1'),0::bigint,'failed attempt still fences delayed ACKs');
select pg_temp.deploy(:'eb','v2');
select ok(not amux.app_api_environment_edge_ready(:'edge'),'new release must be observed');
select amux.app_api_begin_environment_edge(:'actor',:'edge',gen_random_uuid()) proof2 \gset
select is(pg_temp.accepted_acks(:'proof2'),3::bigint,'replacement deployment receives three ACKs');
select pg_temp.deploy(:'eb','v1') restored \gset
select isnt(:'restored'::uuid,:'original'::uuid,'restoring an earlier artifact uses a new attempt');
select is(pg_temp.accepted_acks(:'proof1')+pg_temp.accepted_acks(:'proof2'),0::bigint,'neither prior release can confirm restoration');
select ok(not amux.app_api_environment_edge_ready(:'edge'),'same digest cannot restore readiness');
select amux.app_api_begin_environment_edge(:'actor',:'edge',gen_random_uuid()) proof3 \gset
select is(:'proof3'::jsonb->>'targetDeploymentId',:'restored','challenge references restored attempt');
select is(:'proof3'::jsonb->>'callerDeploymentId',:'caller_attempt','caller attempt unchanged');
select is((select current_deployment_id from amux.app_environments where id=:'bt'),:'sibling_attempt'::uuid,'Test unaffected');
select is(pg_temp.accepted_acks(:'proof3'),3::bigint,'fresh ACKs accepted');
select ok(amux.app_api_environment_edge_ready(:'edge'),'restored release ready with fresh receipts');
select * from finish();
rollback;
