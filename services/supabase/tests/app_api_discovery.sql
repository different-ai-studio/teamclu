begin;
select no_plan();
\i fixtures/app_api_catalog.sql
select throws_ok($$select pg_temp.catalog('draft',pg_temp.draft(0,'bad')||jsonb_build_object('deploymentId',gen_random_uuid()))$$,
 'PT409','app_api_deployment_stale','unknown deployment');
select is((select visibility::text from amux.apps where id=:'b'),'personal','private provider');
update amux.apps set deploy_attempt_id=gen_random_uuid() where id=:'b' returning deploy_attempt_id as attempt \gset
select pg_temp.catalog('draft',pg_temp.draft(0,'one')||jsonb_build_object('deploymentId',:'attempt')) d \gset
select is(pg_temp.catalog('list','{}',true)->'items','[]'::jsonb,'draft is private');
select pg_temp.catalog('diff',:'d')#>>'{changes,0,id}' op \gset
select throws_ok(format('select pg_temp.catalog(''detail'',%L)',jsonb_build_object('operationId',:'op')),
 'PT404',null,'guessed draft operation invisible');
select throws_ok(format('select pg_temp.catalog(''publish'',pg_temp.publish(%L),true)',:'d'),'PT403',null,'writer cannot publish');
select throws_ok(format('select pg_temp.catalog(''publish'',pg_temp.publish(%L)-''confirmTeamVisibility'')',:'d'),
 'PT422','app_api_visibility_required','visibility must be explicit');
savepoint redeploy;
update amux.apps set deploy_attempt_id=gen_random_uuid() where id=:'b';
select throws_ok(format('select pg_temp.catalog(''publish'',pg_temp.publish(%L))',:'d'),
 'PT409','app_api_deployment_stale','deployment changed since preview');
rollback to redeploy;
select throws_ok(format('select pg_temp.catalog(''publish'',pg_temp.publish(%L)||jsonb_build_object(''digest'',repeat(''b'',64)))',:'d'),
 'PT409','app_api_version_conflict','digest mismatch');
select is(pg_temp.catalog('publish',pg_temp.publish(:'d')),:'d'::jsonb,'publish');
select is(pg_temp.catalog('publish',pg_temp.publish(:'d')),:'d'::jsonb,'publish retry');
select is((select count(*) from amux.app_api_stage_one_routes),0::bigint,'no grants');
select is((select count(*) from amux.app_api_jobs),0::bigint,'no Kong job');
delete from amux.app_grants where app_id=:'b' and principal_user_id=:'writer';
select pg_temp.catalog('list','{"limit":1}',true) page \gset
select ok(:'page'::jsonb->>'nextCursor' is not null,'team member sees first page');
select isnt(pg_temp.catalog('list',jsonb_build_object('cursor',:'page'::jsonb->>'nextCursor','limit',1),true)#>>'{items,0,id}',
 :'page'::jsonb#>>'{items,0,id}','stable pagination');
select throws_ok(format('select pg_temp.catalog(''list'',%L,true)',jsonb_build_object('cursor',:'page'::jsonb->>'nextCursor','q','other')),
 'PT422','app_api_invalid_cursor','filter mismatch');
select is(pg_temp.catalog('list','{"q":"widget","path":"items","method":"GET"}',true)#>>'{items,0,id}',:'op','combined filters');
select ok(not (pg_temp.catalog('detail',jsonb_build_object('operationId',:'op'),true) ?|
 array['callerAppIds','deploymentId','documentId','sourceCommit','structureHash','gatewayEnvironmentId']),'minimal projection');
select is(pg_temp.catalog('detail',jsonb_build_object('operationId',:'op'),true)->>'deploymentState','current','matching deployment');
update amux.apps set deploy_attempt_id=gen_random_uuid() where id=:'b';
select is(pg_temp.catalog('detail',jsonb_build_object('operationId',:'op'),true)->>'deploymentState','stale','drift after publication');
\set other '00000000-0000-0010-0000-000000000022'
insert into amux.teams(id,slug,name,oid) values (:'other','remote-team','Remote team',:'team');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values
 ('00000000-0000-0010-0000-000000000403',:'other','member',:'writer','Other team');
insert into amux.members(id,status) values ('00000000-0000-0010-0000-000000000403','active');
select throws_ok(format('select amux.app_api_catalog(%L,''detail'',%L,null,%L)',:'writer',:'other',jsonb_build_object('operationId',:'op')),
 'PT404',null,'same org cannot read across teams');
select throws_ok(format('select amux.app_api_catalog(%L,''list'',%L,null,%L)',:'writer',:'other',jsonb_build_object(
 'cursor',:'page'::jsonb->>'nextCursor','gatewayEnvironmentId',:'env')),'PT422','app_api_invalid_cursor','team-bound cursor');
select pg_temp.catalog('draft',pg_temp.draft(1,'two')#-'{operations,1}') d2 \gset
select is(pg_temp.catalog('diff',:'d2')#>>'{changes,1,change}','removed','removed in preview');
select throws_ok(format('select pg_temp.catalog(''publish'',pg_temp.publish(%L))',:'d2'),'PT409','app_api_removal_blocked','no implicit retirement');
select pg_temp.catalog('draft',jsonb_set(pg_temp.draft(2,'three'),'{operations,0,contentHash}',to_jsonb(repeat('e',64)))) d3 \gset
select is(pg_temp.catalog('diff',:'d3')#>>'{changes,0,change}','documentation','copy only');
select throws_ok(format('select pg_temp.catalog(''publish'',pg_temp.publish(%L))',:'d2'),
 'PT409','app_api_version_conflict','newer draft supersedes preview');
\i fixtures/app_api_grant_route.sql
select pg_temp.grant_route(0,'route',array[:'a'::uuid]);
select count(*) job_count from amux.app_api_jobs \gset
select pg_temp.catalog('publish',pg_temp.publish(:'d3'));
select is((select count(*) from amux.app_api_jobs),:'job_count'::bigint,'documentation edit creates no jobs');
select is((select caller_app_id::text from amux.app_api_stage_one_route_callers where team_id=:'team'),:'a','existing grant preserved');
select pg_temp.catalog('draft',jsonb_set(pg_temp.draft(3,'four'),'{operations,0,structureHash}',to_jsonb(repeat('e',64)))) d4 \gset
select is(pg_temp.catalog('diff',:'d4')#>>'{changes,0,change}','structural','structural change');
select is(pg_temp.catalog('validate')->>'version','4','latest version includes private draft');
select is(pg_temp.catalog('detail',jsonb_build_object('operationId',:'op'),true)->>'version','3','operation identity stable');
update amux.members set status='disabled' where id='00000000-0000-0010-0000-000000000402';
select throws_ok(format('select pg_temp.catalog(''list'',%L,true)',jsonb_build_object('cursor',:'page'::jsonb->>'nextCursor')),
 'PT403',null,'old cursor after membership loss');
select * from finish();
rollback;
