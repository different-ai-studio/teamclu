begin;
select no_plan();
\i fixtures/app_api_b1_entrypoints.psql
\i fixtures/app_api_b1_joint.psql
\i fixtures/app_api_origin_deploy.psql
\i fixtures/app_api_catalog.sql
\set name_a 'initial'
\set name_b 'Prod'
\i fixtures/app_api_scoped_initial.sql
insert into amux.app_environments(app_id,name,branch) values(:'b','Test','main') returning id bt \gset
insert into amux.app_api_apig_gateways values(:'env','gw-private','123','cn-hangzhou','env','api');
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 select :'env',app_id,id,'gateway.test' from amux.app_environments where id in (:'eb',:'bt');
create function pg_temp.scoped(action text,env uuid,input jsonb) returns jsonb language sql as $$
 select amux.app_api_origin_catalog('00000000-0000-0010-0000-000000000201',action,
  '00000000-0000-0010-0000-000000000001','00000000-0000-0010-0000-000000000012',
  input||'{"gatewayEnvironmentId":"00000000-0000-0010-0000-000000000101"}',env,
  case when action='draft' then jsonb_build_object('id',gen_random_uuid(),'ciphertext',repeat('A',95)||'=') end)
$$;
create function pg_temp.directory(action text,input jsonb) returns jsonb language sql as $$
 select amux.app_api_origin_catalog('00000000-0000-0010-0000-000000000202',action,
  '00000000-0000-0010-0000-000000000001',null,input,null,null)
$$;
create function pg_temp.single(v integer,k text) returns jsonb language sql as $$
 select jsonb_set(d,'{operations}',jsonb_build_array(jsonb_set(d#>'{operations,0}','{path}',to_jsonb('/internal/api/v1/'||k))))
 from pg_temp.draft(v,k) d
$$;
set local role service_role;
select throws_ok(format('select pg_temp.scoped(''draft'',%L,%L)',:'bt',
 pg_temp.single(0,'wrong-target')||jsonb_build_object('deploymentId',gen_random_uuid())),
 'PT409','app_api_deployment_stale','draft cannot pin an unverified deployment');
select is(pg_temp.scoped('validate',:'bt','{}')->>'version','0','environment validation before registration');
select throws_ok(format('select pg_temp.scoped(''validate'',%L,''{}'')',:'ea'),
 'PT404',null,'validate rejects another application environment');
savepoint legacy_overlap;
select pg_temp.catalog('draft',jsonb_set(pg_temp.draft(0,'legacy'),'{operations,0,summary}','"legacy-only"')) old_doc \gset
select pg_temp.catalog('publish',pg_temp.publish(:'old_doc'));
select pg_temp.scoped('draft',:'bt',pg_temp.single(1,'items')) scoped_doc \gset
reset role;
select pg_temp.accept_origin(:'b',:'bt',:'env');
set local role service_role;
select pg_temp.scoped('publish',:'bt',pg_temp.publish(:'scoped_doc'));
select pg_temp.directory('list','{"path":"/items"}') overlap \gset
select is(jsonb_array_length(:'overlap'::jsonb->'items'),1,'scoped publication shadows only the matching legacy operation');
select is(pg_temp.directory('list','{"path":"/stats"}')#>'{items,0,appEnvironmentId}','null'::jsonb,
 'other legacy operation remains visible');
select is(pg_temp.directory('list','{"q":"legacy-only"}')->'items','[]'::jsonb,
 'search cannot resurrect a shadowed operation');
select is(pg_temp.directory('detail',jsonb_build_object('operationId',:'overlap'::jsonb#>>'{items,0,id}'))->>'appEnvironmentId',
 :'bt','legacy overlap resolves to the single scoped detail');
rollback to legacy_overlap;
select pg_temp.scoped('draft',:'bt',pg_temp.single(0,'a')) a_doc \gset
reset role;
select pg_temp.accept_origin(:'b',:'bt',:'env');
set local role service_role;
select pg_temp.scoped('publish',:'bt',pg_temp.publish(:'a_doc')) first_pub \gset
select pg_temp.scoped('draft',:'eb',pg_temp.single(1,'b')) b_doc \gset
select ok(pg_temp.scoped('diff',:'eb',:'b_doc')#>'{changes,0}' ? 'callerAppIds','target admin sees impact');
savepoint scope_denial;
select format('select amux.app_api_origin_catalog(%L,%L,%L,%L,%L,%L,null)',
 :'writer','diff',:'team',:'b',:'b_doc'::jsonb||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'eb') diff_sql \gset
select throws_ok(:'diff_sql','PT403','app_api_forbidden','app grant alone does not grant environment access');
reset role;
insert into amux.app_member_access(app_id,member_id,permission_level)
 values(:'b','00000000-0000-0010-0000-000000000402','write');
set local role service_role;
select is(amux.app_api_origin_catalog(:'writer','validate',:'team',:'b',
 jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'eb',null)->>'version','2','writer may validate');
select ok(not (amux.app_api_origin_catalog(:'writer','diff',:'team',:'b',
 :'b_doc'::jsonb||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'eb',null)#>'{changes,0}' ? 'callerAppIds'),
 'writer sees no caller identities');
reset role;
select is(amux.effective_environment_role('00000000-0000-0010-0000-000000000402',:'b',:'eb'),'write',
 'writer inherits environment write access');
insert into amux.app_environment_permissions values(:'b',:'eb','00000000-0000-0010-0000-000000000402','read');
set local role service_role;
select throws_ok(:'diff_sql','PT403','app_api_forbidden','read override blocks writer access to drafts');
reset role;
update amux.app_grants set level='admin' where app_id=:'b' and principal_user_id=:'writer';
update amux.app_member_access set permission_level='admin' where app_id=:'b'
 and member_id='00000000-0000-0010-0000-000000000402';
update amux.app_environment_permissions set level='none' where app_environment_id=:'eb';
select is((select level::text from amux.app_access_for_user(:'b',:'writer')),'admin','app admin still has app access');
select is(amux.effective_environment_role('00000000-0000-0010-0000-000000000402',:'b',:'eb'),'none',
 'explicit deny governs the environment');
set local role service_role;
select throws_ok(:'diff_sql','PT403','app_api_forbidden','app admin denied scoped diff');
select throws_ok(format('select amux.app_api_origin_catalog(%L,''validate'',%L,%L,%L,%L,null)',
 :'writer',:'team',:'b',jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'eb'),
 'PT403','app_api_forbidden','app admin denied scoped validation');
reset role;
insert into amux.app_environment_permissions values(:'b',:'bt','00000000-0000-0010-0000-000000000402','none');
set local role service_role;
select is(pg_temp.directory('list','{}')#>>'{items,0,appEnvironmentId}',:'bt',
 'published team catalog remains readable');
rollback to scope_denial;
select is(jsonb_array_length(pg_temp.scoped('diff',:'eb',:'b_doc')->'changes'),1,
 'Prod diff excludes Test operations');
select throws_ok(format('select pg_temp.scoped(''diff'',%L,%L)',:'bt',:'b_doc'),
 'PT409','app_api_context_conflict','sibling diff blocked');
select throws_ok(format('select pg_temp.scoped(''diff'',null,%L)',:'b_doc'),
 'PT409','app_api_context_conflict','legacy diff cannot omit environment');
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'bt',pg_temp.publish(:'b_doc')),
 'PT409',null,'document belongs to Prod only');
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'eb',
 pg_temp.publish(:'b_doc')||'{"expectedVersion":1}'),'PT409','app_api_version_conflict','stale version rejected');
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'eb',
 pg_temp.publish(:'b_doc')||'{"confirmTeamVisibility":false}'),'PT422',null,'visibility confirmation required');
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'eb',
 pg_temp.publish(:'b_doc')||'{"retirementPreviews":{"stale":{}}}'),'PT409','app_api_removal_blocked',
 'a global retirement preview cannot retire a sibling path');
reset role;
update amux.app_api_documents set deployment_id=gen_random_uuid() where id=(:'b_doc'::jsonb->>'documentId')::uuid;
set local role service_role;
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'eb',pg_temp.publish(:'b_doc')),
 'PT409','app_api_deployment_stale','deployment no longer matches the approved draft');
reset role;
update amux.app_api_documents set deployment_id=null where id=(:'b_doc'::jsonb->>'documentId')::uuid;
set local role service_role;
reset role;
select pg_temp.accept_origin(:'b',:'eb',:'env');
set local role service_role;
select lives_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'eb',pg_temp.publish(:'b_doc')),
 'Prod may publish a disjoint path without retiring Test');
select is(pg_temp.scoped('publish',:'bt',pg_temp.publish(:'a_doc')),:'first_pub'::jsonb,
 'Test publication replay survives newer Prod versions');
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'bt',
 pg_temp.publish(:'a_doc')||'{"migrationNotes":"changed"}'),'PT409','app_api_idempotency_conflict',
 'changed payload cannot replay a receipt');
select throws_ok(format('select amux.app_api_origin_catalog(%L,''publish'',%L,%L,%L,%L,null)',
 :'writer',:'team',:'b',pg_temp.publish(:'a_doc')||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'bt'),
 'PT403',null,'writer cannot replay an administrator receipt');
select is(jsonb_array_length(pg_temp.directory('list','{}')->'items'),2,
 'both environments stay discoverable after publishing Prod');
select pg_temp.directory('list',jsonb_build_object('appEnvironmentId',:'bt')) test_page \gset
select is(:'test_page'::jsonb#>>'{items,0,path}','/internal/api/v1/a','filter by environment');
select jsonb_build_object('operationId',:'test_page'::jsonb#>>'{items,0,id}') lookup \gset
select is(pg_temp.directory('detail',:'lookup')->>'appEnvironmentId',:'bt','unambiguous detail');
savepoint shared;
select pg_temp.scoped('draft',:'eb',jsonb_set(pg_temp.single(2,'shared'),'{operations}',
 (pg_temp.single(2,'a')->'operations')||(pg_temp.single(2,'b')->'operations'))) shared \gset
select pg_temp.scoped('publish',:'eb',pg_temp.publish(:'shared'));
select throws_ok(format('select pg_temp.directory(''detail'',%L)',:'lookup'),
 'PT409','app_api_ambiguous_environment','shared operation needs explicit environment');
select is(pg_temp.directory('detail',:'lookup'::jsonb||jsonb_build_object('appEnvironmentId',:'bt'))->>'version',
 '1','Test detail retains Test version');
select is(pg_temp.directory('detail',:'lookup'::jsonb||jsonb_build_object('appEnvironmentId',:'eb'))->>'version',
 '3','Prod detail uses newest Prod version');
select pg_temp.directory('list','{"path":"/api/v1/a","limit":1}') first_page \gset
select pg_temp.directory('list',jsonb_build_object('path','/api/v1/a','limit',1,
 'cursor',:'first_page'::jsonb->>'nextCursor')) next_page \gset
select isnt(:'first_page'::jsonb#>>'{items,0,appEnvironmentId}',:'next_page'::jsonb#>>'{items,0,appEnvironmentId}',
 'composite cursor preserves both occurrences of a shared operation');
select is(:'next_page'::jsonb#>>'{items,0,id}',:'lookup'::jsonb->>'operationId','second occurrence has same ID');
select throws_ok(format('select pg_temp.directory(''list'',%L)',jsonb_build_object('path','/api/v1/a',
 'cursor',:'first_page'::jsonb->>'nextCursor','appEnvironmentId',:'bt')),
 'PT422','app_api_invalid_cursor','cursor bound to environment filter');
reset role;
delete from amux.app_links where app_id=:'b';
set local role service_role;
select is(pg_temp.directory('list','{}')->'items','[]'::jsonb,'lost link hides all publications');
rollback to shared;
select pg_temp.scoped('draft',:'bt',pg_temp.single(2,'c')) removal \gset
select is(pg_temp.scoped('diff',:'bt',:'removal')#>>'{changes,0,path}','/internal/api/v1/a',
 'Test compares against its own last published version');
select throws_ok(format('select pg_temp.scoped(''publish'',%L,%L)',:'bt',pg_temp.publish(:'removal')),
 'PT409','app_api_removal_blocked','own path removal waits for environment-specific retirement');
reset role;
select is((select count(*) from amux.app_api_document_publications where app_id=:'b'),2::bigint,
 'one publication per accepted document');
select is((select count(*) from amux.app_api_operations where app_id=:'b' and retiring_at is null
 and retired_at is null and path in ('/internal/api/v1/a','/internal/api/v1/b')),2::bigint,'both operations stay active');
select * from finish();
rollback;
