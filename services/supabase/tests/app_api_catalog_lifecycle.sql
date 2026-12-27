begin;
select no_plan();
\i fixtures/app_api_catalog.sql
\i fixtures/app_api_grant_route.sql
select ok(has_function_privilege('service_role','amux.app_api_operation(uuid,text,uuid,jsonb,jsonb)','execute'),'FC may invoke');
select ok(not has_function_privilege('authenticated','amux.app_api_operation(uuid,text,uuid,jsonb,jsonb)','execute'),'no caller spoofing');
select ok(not exists(select from pg_proc where pronamespace='amux'::regnamespace
 and proname in ('app_api_stage_one_put_core','app_api_default_put_core','app_api_operation_core','app_api_operation_view','app_api_retirement_ack')
 and has_function_privilege('service_role',oid,'execute')),'no direct bypass of RPC');
select pg_temp.grant_route(0,'legacy',array[:'a'::uuid]);
select is((select count(*) from amux.app_api_operations),0::bigint,'legacy route creates no documentation');
select pg_temp.catalog('draft',pg_temp.draft(0,'first')) d \gset
select pg_temp.catalog('publish',pg_temp.publish(:'d'));
select pg_temp.catalog('diff',:'d')#>>'{changes,0,id}' op \gset
create function pg_temp.operation(action text, op uuid, binding integer, version integer, k text, caller uuid default '00000000-0000-0010-0000-000000000011')
returns jsonb language sql as $$
 select amux.app_api_operation(
 case when action in ('own','withdraw') then '00000000-0000-0010-0000-000000000202' else '00000000-0000-0010-0000-000000000201' end::uuid,
 action,case when action in ('own','withdraw') then caller else '00000000-0000-0010-0000-000000000012'::uuid end,
 jsonb_build_object('gatewayEnvironmentId','00000000-0000-0010-0000-000000000101','operationId',op,
  'expectedBindingVersion',binding,'expectedRouteVersion',version,'idempotencyKey',k,'callerAppId',caller),
 jsonb_build_object(caller,'encrypted candidate'));
$$;
select is(pg_temp.operation('preview',:'op',0,1,null)->'callerAppIds',jsonb_build_array(:'a'),'preview legacy callers');
select throws_ok(format('select pg_temp.operation(''grant'',%L,0,1,''before'')',:'op'),'PT409','app_api_binding_required','explicit adoption required');
savepoint disabled;
select pg_temp.grant_route(1,'disable',array[:'a'::uuid],false);
select is(pg_temp.operation('bind',:'op',0,2,'bind')->'callerAppIds',jsonb_build_array(:'a'),'binding preserves disabled route');
select is(pg_temp.operation('grant',:'op',1,2,'replace',:'b')->'callerAppIds',jsonb_build_array(:'b'),'never resurrect disabled grants');
rollback to disabled;
savepoint legacy;
delete from amux.app_api_enrollments where app_id=:'a';
select pg_temp.operation('bind',:'op',0,1,'legacy-bind');
select is(pg_temp.operation('grant',:'op',1,1,'add',:'b')->'callerAppIds',jsonb_build_array(:'a',:'b'),'preserve pre-enrollment callers without extra candidates');
select pg_temp.operation('grant',:'op',1,2,'restore-legacy',:'a');
select is((select count(*) from amux.app_api_enrollments where app_id=:'a' and role='caller'),1::bigint,
 'explicitly granting an existing caller repairs missing enrollment');
rollback to legacy;
select pg_temp.grant_route(1,'edit',array[:'a'::uuid]);
select throws_ok(format('select pg_temp.operation(''bind'',%L,0,1,''stale'')',:'op'),'PT409','app_api_version_conflict','stale preview rejected');
select is(pg_temp.operation('bind',:'op',0,2,'bind')->>'routeVersion','2','adoption preserves version');
select throws_ok($$select pg_temp.grant_route(2,'overwrite','{}',false)$$,'PT409','app_api_route_managed','legacy PUT fenced');
savepoint other_gateway;
insert into amux.app_api_environments(id,name) values ('00000000-0000-0010-0000-000000000102','other');
select throws_ok(format('select amux.app_api_stage_one_put_route(%L,%L,%L,gen_random_uuid(),0,%L,%L)',:'admin',
 '00000000-0000-0010-0000-000000000102',:'b','{"method":"GET","path":"/internal/api/v1/items","callerAppIds":[],"enabled":false}',
 'conflict'),'PT409','app_api_route_managed','alternate gateway cannot bypass managed binding');
rollback to other_gateway;
select is(pg_temp.operation('grant',:'op',1,2,'add',:'b')->>'routeVersion','3','grant without caller approval');
select throws_ok(format('select pg_temp.operation(''withdraw'',%L,1,3,''remove'')',:'op'),'PT403',null,'caller admin required');
insert into amux.app_grants(app_id,principal_user_id,level) values(:'a',:'writer','admin');
select ok(not (pg_temp.operation('own',:'op',1,3,null) ? 'callerAppIds'),'own access hides other callers');
savepoint shared_caller;
insert into amux.app_api_environments(id,name) values ('00000000-0000-0010-0000-000000000102','other');
select amux.app_api_stage_one_put_route(:'admin','00000000-0000-0010-0000-000000000102',:'a',gen_random_uuid(),0,
 '{"method":"GET","path":"/internal/api/v1/other","callerAppIds":[],"enabled":false}','another');
select throws_ok(format('select pg_temp.operation(''grant'',%L,1,3,''ambiguous'')',:'op'),
 'PT409','app_api_ambiguous_environment','a second gateway does not permit implicit grants');
savepoint caller_exit;
select is(pg_temp.operation('own',:'op',1,3,null)->>'granted','true','caller can inspect an exact existing grant');
select is(pg_temp.operation('withdraw',:'op',1,3,'leave')->>'granted','false','caller may exit an exact existing grant');
rollback to caller_exit;
select is(pg_temp.operation('revoke',:'op',1,3,'remove-shared')->'callerAppIds',jsonb_build_array(:'b'),
 'provider can subtract shared caller without revoking peers');
rollback to shared_caller;
savepoint shared_provider;
insert into amux.app_api_environments(id,name) values ('00000000-0000-0010-0000-000000000102','other');
select amux.app_api_stage_one_put_route(:'admin','00000000-0000-0010-0000-000000000102',:'b',gen_random_uuid(),0,
 '{"method":"GET","path":"/internal/api/v1/other","callerAppIds":[],"enabled":false}','another');
select throws_ok(format('select pg_temp.operation(''grant'',%L,1,3,''ambiguous'')',:'op'),
 'PT409','app_api_ambiguous_environment','a second gateway does not permit implicit grants');
select is(pg_temp.operation('preview',:'op',1,3,null)->>'bindingVersion','1','bound provider can preview before revoking');
savepoint caller_exit;
select is(pg_temp.operation('own',:'op',1,3,null)->>'granted','true','caller can inspect an exact existing grant');
select is(pg_temp.operation('withdraw',:'op',1,3,'leave')->>'granted','false','caller may exit an exact existing grant');
rollback to caller_exit;
select is(pg_temp.operation('revoke',:'op',1,3,'remove-shared')->'callerAppIds',jsonb_build_array(:'b'),
 'provider can subtract caller from a shared provider without revoking peers');
rollback to shared_provider;
select is(pg_temp.operation('withdraw',:'op',1,3,'remove')->>'granted','false','caller can withdraw');
select is(pg_temp.operation('preview',:'op',1,4,null)->'callerAppIds',jsonb_build_array(:'b'),'preserve other callers');
select is(pg_temp.operation('grant',:'op',1,4,'again')->>'routeVersion','5','regrant');
select throws_ok(format('select pg_temp.operation(''withdraw'',%L,1,3,''remove'')',:'op'),'PT409',null,'old withdrawal cannot overwrite regrant');
select is(pg_temp.operation('revoke',:'op',1,5,'revoke')->>'routeVersion','6','provider revokes');
savepoint old_draft;
select pg_temp.catalog('draft',pg_temp.draft(1,'old-draft')) old_doc \gset
select pg_temp.operation('retire',:'op',1,6,'retire');
select throws_ok(format('select pg_temp.catalog(''publish'',pg_temp.publish(%L))',:'old_doc'),'PT409','app_api_operation_inactive','older draft cannot republish retiring identity');
rollback to old_draft;
create temp table late as select * from amux.app_api_stage_one_publisher_direct_claim(:'env',60);
select ok((select amux.app_api_stage_one_publisher_snapshot(environment_id,id,generation,lease_token) is not null from late),'stale snapshot captured');
select ok((select amux.app_api_stage_one_publisher_prepare(environment_id,id,generation,lease_token,repeat('a',64)) from late),'stale prepare');
select is(pg_temp.operation('retire',:'op',1,6,'retire')->>'state','retiring','wait for gateway release');
select throws_ok(format('select pg_temp.catalog(''detail'',%L)',jsonb_build_object('operationId',:'op')),
 'PT404',null,'retiring operation immediately leaves the directory');
select throws_ok(format('select pg_temp.operation(''grant'',%L,1,7,''late'')',:'op'),'PT409',null,'no new grants');
select throws_ok($$select pg_temp.catalog('draft',pg_temp.draft(1,'second'))$$,'PT409',null,'path fenced until ACK');
select ok(not (select amux.app_api_stage_one_publisher_direct_finish(environment_id,id,generation,lease_token,true,repeat('a',64),null,'[]') from late),'late ACK rejected');
select is(pg_temp.operation('preview',:'op',1,7,null)->>'state','retiring','late ACK cannot release path');
create temp table pub as select * from amux.app_api_stage_one_publisher_direct_claim(:'env',60);
select ok((select amux.app_api_stage_one_publisher_snapshot(environment_id,id,generation,lease_token) is not null from pub),'snapshot');
select ok((select amux.app_api_stage_one_publisher_prepare(environment_id,id,generation,lease_token,repeat('e',64)) from pub),'prepare');
savepoint uncertain;
update amux.app_api_environments set direct_write_hash=sha256('ambiguous'),direct_write_started_at=now() where id=:'env';
select ok(not (select amux.app_api_stage_one_publisher_direct_finish(environment_id,id,generation,lease_token,true,repeat('e',64),null,'[]') from pub),'unknown write blocks ACK');
select is(pg_temp.operation('preview',:'op',1,7,null)->>'state','retiring','unknown write cannot release path');
rollback to uncertain;
select ok((select amux.app_api_stage_one_publisher_direct_finish(environment_id,id,generation,lease_token,true,repeat('e',64),null,'[]') from pub),'direct ACK');
select is(pg_temp.operation('preview',:'op',1,7,null)->>'state','retired','confirmed absence releases path');
select pg_temp.catalog('draft',pg_temp.draft(1,'second')) d2 \gset
select pg_temp.catalog('publish',pg_temp.publish(:'d2'));
select id op2 from amux.app_api_operations where path='/internal/api/v1/items' and retired_at is null \gset
select isnt(:'op2'::uuid,:'op'::uuid,'same path gets a new identity');
select is(pg_temp.operation('bind',:'op2',0,7,'bind2')->>'bindingVersion','2','new binding generation');
select is(pg_temp.operation('preview',:'op2',2,7,null)->'callerAppIds','[]'::jsonb,'empty grant set');
select pg_temp.catalog('draft',pg_temp.draft(2,'third')#-'{operations,0}') d3 \gset
select pg_temp.catalog('diff',:'d3')#>>'{changes,0,retirementPreview}' token \gset
savepoint stale_removal;
select pg_temp.operation('grant',:'op2',2,7,'new');
select throws_ok(format('select pg_temp.catalog(''publish'',pg_temp.publish(%L)||%L::jsonb)',:'d3',
 jsonb_build_object('retirementPreviews',jsonb_build_object(:'op2',:'token'))),'PT409','app_api_removal_blocked','grant changes invalidate removal preview');
select is(pg_temp.operation('preview',:'op2',2,8,null)->'callerAppIds',jsonb_build_array(:'a'),'stale removal leaves grant intact');
rollback to stale_removal;
select pg_temp.catalog('publish',pg_temp.publish(:'d3')||jsonb_build_object('retirementPreviews',jsonb_build_object(:'op2',:'token')));
select is(pg_temp.operation('preview',:'op2',2,8,null)->>'state','retiring','confirmed document removal uses same flow');
select * from finish();
rollback;
