begin;
select no_plan();
\i fixtures/app_api_catalog.sql

select has_function('amux','app_api_requests',array['uuid','text','uuid','jsonb','jsonb'],'request RPC');
select ok(not has_function_privilege('authenticated','amux.app_api_requests(uuid,text,uuid,jsonb,jsonb)','execute'),'no forged identities');
select ok(not has_table_privilege('service_role','amux.app_api_request_audit','update'),'audit is append only');
create function pg_temp.req(action text,input jsonb default '{}',who uuid default '00000000-0000-0010-0000-000000000201')
returns jsonb language sql as $$
 select amux.app_api_requests(who,action,
 case when action in ('inbox','decision') then '00000000-0000-0010-0000-000000000012'
 else '00000000-0000-0010-0000-000000000011' end::uuid,
 input||'{"gatewayEnvironmentId":"00000000-0000-0010-0000-000000000101"}',
 '{"00000000-0000-0010-0000-000000000011":"synthetic ciphertext"}');
$$;
select pg_temp.catalog('draft',pg_temp.draft(0,'first')) d \gset
select jsonb_build_object('targetAppId',:'b','purpose','reports','idempotencyKey','req1',
 'operationIds',jsonb_agg(id order by path)) payload from amux.app_api_operations where app_id=:'b' \gset
select throws_ok(format('select pg_temp.req(''create'',%L)',:'payload'),'PT404',null,'draft is unavailable');
select pg_temp.catalog('publish',pg_temp.publish(:'d'));
select throws_ok(format('select pg_temp.req(''create'',%L,%L)',:'payload',:'writer'),'PT403',null,'only caller admin may request');
select throws_ok(format('select pg_temp.req(''inbox'',''{}'',%L)',:'writer'),'PT403',null,'provider writer cannot read requests');

insert into amux.app_grants(app_id,principal_user_id,level) values(:'a',:'writer','admin');
set local role service_role;
select pg_temp.req('create',:'payload',:'writer') r \gset
select is(pg_temp.req('create',:'payload',:'writer'),:'r'::jsonb,'create retry');
select is(pg_temp.req('list','{}',:'writer')#>'{items,0}',:'r'::jsonb,'caller only sees own status');
select ok(not (:'r'::jsonb ? 'previewToken'),'no preview on caller side');
select pg_temp.req('inbox')#>>'{items,0,previewToken}' token \gset
reset role;
select is((select count(*) from amux.app_api_callers),0::bigint,'request creates no credentials');
select jsonb_build_object('requestId',:'r'::jsonb->'id','callerAppId',:'a','expectedVersion',1,'previewToken',:'token',
 'idempotencyKey','approve','approvedOperationIds',jsonb_build_array(:'payload'::jsonb#>>'{operationIds,0}')) decision \gset
select throws_ok(format('select pg_temp.req(''decision'',%L)',jsonb_set(:'decision','{approvedOperationIds}',jsonb_build_array(gen_random_uuid()))),
 'PT422',null,'no expansion');
select throws_ok(format('select pg_temp.req(''decision'',%L)',jsonb_set(:'decision','{callerAppId}',to_jsonb(:'b'::text))),
 'PT422',null,'caller substitution');
savepoint removed;
delete from amux.app_grants where app_id=:'a' and principal_user_id=:'writer';
select throws_ok(format('select pg_temp.req(''decision'',%L)',:'decision'),'PT403',null,'requester no longer admin');
rollback to removed;
savepoint cancelled;
select is(pg_temp.req('cancel',jsonb_build_object('requestId',:'r'::jsonb->'id','expectedVersion',1,'idempotencyKey','cancel'))->>'status',
 'cancelled','cancel pending');
select throws_ok(format('select pg_temp.req(''decision'',%L)',:'decision'),'PT409',null,'cannot approve cancelled');
rollback to cancelled;
savepoint rejected;
select is(pg_temp.req('decision',jsonb_set(:'decision','{approvedOperationIds}','[]'))->>'status','rejected','empty approval rejects all');
select is((select count(*) from amux.app_api_jobs),0::bigint,'no jobs on rejection');
rollback to rejected;
savepoint retired;
-- Retire the last operation in the decision lock order. The first grant and
-- all provisioning work must roll back if the second operation is invalid.
select id last_op from amux.app_api_operations where app_id=:'b' order by id desc limit 1 \gset
select amux.app_api_operation(:'admin','retire',:'b',jsonb_build_object('gatewayEnvironmentId',:'env',
 'operationId',:'last_op','expectedBindingVersion',0,'expectedRouteVersion',0,'idempotencyKey','retire'),'{}');
select pg_temp.req('inbox')#>'{items,0}' retired_preview \gset
select ok(:'retired_preview'::jsonb->'items' @> jsonb_build_array(jsonb_build_object('operationId',:'last_op','unavailable',true)),
 'retired operation unavailable even on refreshed preview');
select throws_ok(format('select pg_temp.req(''decision'',%L)',:'decision'::jsonb||jsonb_build_object(
 'approvedOperationIds',:'payload'::jsonb->'operationIds','previewToken',:'retired_preview'::jsonb->'previewToken')),
 'PT409',null,'retired item blocks batch');
select is((select count(*) from amux.app_api_callers),0::bigint,'no caller provisioning after rollback');
select is((select count(*) from amux.app_api_stage_one_routes),0::bigint,'no partial route after rollback');
select is(pg_temp.req('list')#>>'{items,0,status}','pending','original request remains pending');
rollback to retired;
select pg_temp.catalog('draft',pg_temp.draft(1,'second')) d2 \gset
select pg_temp.catalog('publish',pg_temp.publish(:'d2'));
select throws_ok(format('select pg_temp.req(''decision'',%L)',:'decision'),'PT409',null,'publication invalidates preview');
select jsonb_set(:'decision','{previewToken}',pg_temp.req('inbox')#>'{items,0,previewToken}') decision \gset
select pg_temp.req('decision',:'decision') done \gset
select is(:'done'::jsonb->>'status','partial','subset terminal');
select is(:'done'::jsonb#>>'{items,0,documentVersion}','1','snapshot frozen');
select is(:'done'::jsonb#>>'{items,0,status}','approved','requested subset');
select is(:'done'::jsonb#>>'{items,1,status}','rejected','remainder rejected');
select is(pg_temp.req('decision',:'decision'),:'done'::jsonb,'decision replay read-only');
select is((select count(*) from amux.app_api_stage_one_routes where target_app_id=:'b' and enabled),1::bigint,'one real grant');
select is((select count(*) from amux.app_api_request_audit where actor_user_id=:'admin' and requester_user_id=:'writer'
 and purpose='reports' and action='decision' and before_state<>after_state),1::bigint,'records actor, requester and actual changes');
select throws_ok(format('select pg_temp.req(''cancel'',%L)',jsonb_build_object('requestId',:'r'::jsonb->'id','expectedVersion',2,'idempotencyKey','late')),
 'PT409',null,'terminal even with current version');
select pg_temp.req('create',:'payload'::jsonb||'{"idempotencyKey":"again"}') again \gset
savepoint paging;
select pg_temp.req('inbox','{"limit":1}') first_page \gset
select is(:'first_page'::jsonb->>'nextCursor',:'again'::jsonb->>'id','inbox cursor is last request on page');
select is(jsonb_array_length(:'first_page'::jsonb->'items'),1,'lookahead excluded');
select pg_temp.req('inbox',jsonb_build_object('cursor',:'again'::jsonb->'id')) second_page \gset
select is(:'second_page'::jsonb#>>'{items,0,id}',:'r'::jsonb->>'id','next page excludes anchor');
select is(:'second_page'::jsonb->'nextCursor','null'::jsonb,'last page has null cursor');
select is(pg_temp.req('list',jsonb_build_object('requestId',:'r'::jsonb->'id'))->'items',
 jsonb_build_array(:'done'::jsonb),'requestId narrows caller history');
select throws_ok(format('select amux.app_api_requests(%L,''inbox'',%L,%L)',:'admin',:'a',
 jsonb_build_object('gatewayEnvironmentId',:'env','cursor',:'again'::jsonb->'id')),
 'PT404',null,'outgoing request cannot anchor same App inbox');
select throws_ok($$select pg_temp.req('list','{"limit":0}')$$,'PT422',null,'nonpositive limit');
select throws_ok($$select pg_temp.req('inbox','{"limit":51}')$$,'PT422',null,'oversized limit');
select count(pg_temp.req('create',:'payload'::jsonb||jsonb_build_object('idempotencyKey','page-'||i))) from generate_series(1,19) i;
update amux.app_api_requests set created_at=now() where caller_app_id=:'a';
select pg_temp.req('list') tied \gset
select is(jsonb_array_length(:'tied'::jsonb->'items'),20,'bounded default page');
select is(pg_temp.req('list',jsonb_build_object('cursor',:'tied'::jsonb->'nextCursor'))#>>'{items,0,id}',
 (select id::text from amux.app_api_requests where caller_app_id=:'a' order by id limit 1),'stable descending UUID tie break');
rollback to paging;
savepoint missing_enrollment;
delete from amux.app_api_enrollments where app_id=:'a' and role='caller';
select pg_temp.req('decision',:'decision'::jsonb||jsonb_build_object('idempotencyKey','repair','requestId',:'again'::jsonb->'id',
 'previewToken',pg_temp.req('inbox',jsonb_build_object('requestId',:'again'::jsonb->'id'))#>'{items,0,previewToken}'));
select is((select count(*) from amux.app_api_enrollments where app_id=:'a' and role='caller'),1::bigint,
 'approval repairs missing enrollment for an already enabled caller');
rollback to missing_enrollment;
select pg_temp.req('decision',:'decision'::jsonb||jsonb_build_object('idempotencyKey','again-approve','requestId',:'again'::jsonb->'id',
 'previewToken',pg_temp.req('inbox',jsonb_build_object('requestId',:'again'::jsonb->'id'))#>'{items,0,previewToken}'));
select is((select version from amux.app_api_stage_one_routes where target_app_id=:'b'),1,'already approved does not rewrite route');
select amux.app_api_operation(:'admin','revoke',:'b',jsonb_build_object('gatewayEnvironmentId',:'env',
 'operationId',:'payload'::jsonb#>>'{operationIds,0}','callerAppId',:'a','expectedBindingVersion',1,
 'expectedRouteVersion',1,'idempotencyKey','revoke'),'{}');
select is(pg_temp.req('decision',:'decision'),:'done'::jsonb,'replay returns historical decision');
select is((select count(*) from amux.app_api_stage_one_route_callers),0::bigint,'replay does not recreate grant');
select * from finish();
rollback;
