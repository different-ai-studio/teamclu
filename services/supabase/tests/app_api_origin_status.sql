begin;
select no_plan();
\i fixtures/app_api_origin_inventory.psql
\set agent '00000000-0000-0010-0000-000000000203'
\set actor '00000000-0000-0010-0000-000000000403'
insert into auth.users(id,email,aud,role,instance_id) values
 (:'agent','api-agent@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values(:'actor',:'team','agent',:'agent','API Agent');
insert into amux.agents(id,owner_member_id,status) values(:'actor','00000000-0000-0010-0000-000000000401','active');
set local role service_role;
select amux.app_api_origin_catalog(:'agent','list',:'team',null,'{"limit":1}',null,null) legacy \gset
select is(:'legacy'::jsonb#>'{items,0,appEnvironmentId}','null'::jsonb,'legacy item has no environment');
select is(length(:'legacy'::jsonb->>'nextCursor'),96,'legacy cursor length retained');
select is(jsonb_array_length(amux.app_api_origin_catalog(:'agent','list',:'team',null,
 jsonb_build_object('cursor',:'legacy'::jsonb->>'nextCursor'),null,null)->'items'),1,'active agent can resume');
reset role;
savepoint outsider;
select gen_random_uuid() other_team, gen_random_uuid() outsider, gen_random_uuid() outsider_actor \gset
insert into amux.teams(id,slug,name,oid) values(:'other_team','other-team','Other team',:'team');
insert into auth.users(id,email,aud,role,instance_id) values
 (:'outsider','outside@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.actors(id,team_id,actor_type,user_id,display_name)
 values(:'outsider_actor',:'other_team','member',:'outsider','Other team member');
insert into amux.members(id,status) values(:'outsider_actor','active');
set local role service_role;
select throws_ok(format('select amux.app_api_origin_catalog(%L,''list'',%L,null,%L,null,null)',
 :'outsider',:'team',jsonb_build_object('cursor',:'legacy'::jsonb->>'nextCursor')),
 'PT403','app_api_forbidden','a different team in the same organization cannot resume discovery');
select throws_ok(format('select amux.app_api_origin_catalog(%L,''detail'',%L,null,%L,null,null)',
 :'outsider',:'team',jsonb_build_object('operationId',:'legacy'::jsonb#>>'{items,0,id}')),
 'PT403','app_api_forbidden','an operation ID does not grant another team access');
rollback to outsider;
savepoint disabled_owner;
update amux.members set status='disabled' where id='00000000-0000-0010-0000-000000000401';
set local role service_role;
select throws_ok(format('select amux.app_api_origin_catalog(%L,''list'',%L,null,%L,null,null)',
 :'agent',:'team',jsonb_build_object('cursor',:'legacy'::jsonb->>'nextCursor')),
 'PT403','app_api_forbidden','cursor cannot outlive owner membership');
rollback to disabled_owner;
set local role service_role;
select is(amux.app_api_origin_catalog(:'admin','diff',:'team',:'b',
 :'draft'::jsonb||jsonb_build_object('gatewayEnvironmentId',:'env'::text),null,null)->>'documentId',
 :'draft'::jsonb->>'documentId','legacy diff without an environment remains available');
select throws_ok(format('select amux.app_api_origin_catalog(%L,''diff'',%L,%L,%L,%L,null)',
 :'admin',:'team',:'b',:'draft'::jsonb||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'eb'),
 'PT409','app_api_context_conflict','cannot claim legacy document in scoped diff');
select is(amux.app_api_origin_status(:'b',:'bt',:'admin','status'),
 '{"status":"unconfigured","revision":null,"deploymentId":null,"checkedAt":null,"failure":null}'::jsonb,
 'sibling has no credential');
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','status'),
 '{"status":"pending_deployment","revision":1,"deploymentId":null,"checkedAt":null,"failure":null}'::jsonb,
 'registration waits for deployment');
select throws_ok(format('select amux.app_api_origin_status(%L,%L,%L,%L)',:'b',:'eb',:'writer',action),
 'PT403','app_api_forbidden','ordinary member denied '||action) from unnest(array['status','recheck']) action;
select throws_ok(format('select amux.app_api_origin_status(%L,%L,%L,''status'')',:'a',:'eb',:'admin'),
 'PT404',null,'wrong app rejected');
select throws_ok(format('select amux.app_api_origin_status(%L,%L,%L,''reset'')',:'b',:'eb',:'admin'),
 'PT422','invalid_action','no key mutation');
reset role;
select pg_temp.deploy_origin(:'b',:'eb');
select current_deployment_id dep from amux.app_environments where id=:'eb' \gset
set local role service_role;
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','status'),
 jsonb_build_object('status','pending','revision',1,'deploymentId',:'dep','checkedAt',null,'failure',null),
 'pending current deployment');
select amux.app_api_origin_next(:'env',30) job \gset
select amux.app_api_origin_finish(:'eb',(:'job'::jsonb->>'lease')::uuid,'failed','trigger');
select amux.app_api_origin_status(:'b',:'eb',:'admin','status') result \gset
select is(:'result'::jsonb,jsonb_build_object('status','failed','revision',1,'deploymentId',:'dep',
 'checkedAt',(:'result'::jsonb->>'checkedAt')::timestamptz,'failure','trigger'),'only safe failure fields');
select ok(:'result'::jsonb->>'checkedAt' is not null,'check time returned');
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','recheck')->>'status','pending','admin retries');
select amux.app_api_origin_next(:'env',30) job \gset
select amux.app_api_origin_finish(:'eb',(:'job'::jsonb->>'lease')::uuid,'unknown','unavailable');
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','status')->>'status','unknown','unknown remains distinct');
select amux.app_api_origin_status(:'b',:'eb',:'admin','recheck');
select amux.app_api_origin_next(:'env',30) job \gset
select amux.app_api_origin_finish(:'eb',(:'job'::jsonb->>'lease')::uuid,'passed',null);
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','status')->>'status','passed','current acceptance');
reset role;
savepoint drift;
update amux.app_api_scoped_origins set trigger_id='different' where app_environment_id=:'eb';
set local role service_role;
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','status')->>'status','pending','drift invalidates acceptance');
rollback to drift;
savepoint protection;
update amux.app_environments set protected=true where id=:'eb';
set local role service_role;
select lives_ok(format('select amux.app_api_origin_status(%L,%L,%L,''status'')',:'b',:'eb',:'admin'),
 'protected status remains readable');
select throws_ok(format('select amux.app_api_origin_status(%L,%L,%L,''recheck'')',:'b',:'eb',:'admin'),
 'PT409','app_api_context_conflict','protected retry rejected');
rollback to protection;
set local role service_role;
select amux.app_api_origin_secret(:'b',:'eb',:'admin','reset',
 jsonb_build_object('id',:'tb'::jsonb->>'id','ciphertext',repeat('Y',95)||'='),1) candidate \gset
select is(amux.app_api_origin_status(:'b',:'eb',:'admin','status'),
 '{"status":"pending_deployment","revision":2,"deploymentId":null,"checkedAt":null,"failure":null}'::jsonb,
 'previous revision cannot satisfy reset');
reset role;
select ok(not has_function_privilege(r,'amux.app_api_origin_status(uuid,uuid,uuid,text)','execute'),r||' denied')
 from unnest(array['anon','authenticated']) r;
select * from finish();
rollback;
