begin;
select no_plan();
select has_table('amux','app_environment_gateways','gateway relation installed');
\i fixtures/app_api_1b.sql
\set actor '00000000-0000-0010-0000-000000000401'
\set bob '00000000-0000-0010-0000-000000000402'
insert into amux.app_environments(app_id,name) values(:'a','Test') returning id ea \gset
insert into amux.app_environments(app_id,name) values(:'b','Prod') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 values(:'a',:'ea','active','fixture'),(:'b',:'eb','active','fixture');
select ok(not has_table_privilege('service_role','amux.app_environment_gateways','insert'),'read only associations');
select ok(not has_function_privilege('authenticated','amux.read_environment_snapshot(uuid,uuid,uuid)','execute'),'private snapshot');
select throws_ok(format('select amux.read_environment_snapshot(%L,%L,%L)',:'actor',:'a',:'eb'),'PT404',null,'mixed pair');
select throws_ok(format('insert into amux.app_environment_gateways values (%L,%L,%L)',:'a',:'eb',:'env'),'23503',null,'composite foreign key');
insert into amux.app_api_environments(name) values ('secondary') returning id gw2 \gset
insert into amux.app_environment_gateways values (:'a',:'ea',:'gw2'),(:'a',:'ea',:'env'),(:'b',:'eb',:'env');
select throws_ok(format('insert into amux.app_environment_gateways values (%L,%L,%L)',:'a',:'ea',:'env'),'23505',null,'duplicate association');
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state)
 values(:'env',:'team',:'a','caller','ready'),(:'gw2',:'team',:'a','caller','ready');
update amux.app_environments set generation=9007199254740993 where id=:'ea';
set local role service_role;
select amux.lock_environment_snapshots(array[:'b',:'a']::uuid[],array[:'eb',:'ea']::uuid[]);
select amux.read_environment_snapshot(:'actor',:'a',:'ea') s \gset
select is(:'s'::jsonb->>'revision',format('[1,"%s","%s","4","9007199254740993",null]',:'a',:'ea'),'v1 revision exact');
select is(:'s'::jsonb->>'effectiveRole','admin','uses actor identity');
select is(:'s'::jsonb->'gatewayEnvironmentIds',to_jsonb(array(select unnest(array[:'gw2',:'env']) order by 1)),'sorted gateways');
reset role;
update amux.app_environments set name='Renamed' where id=:'ea';
update amux.apps set default_environment_id=:'ea' where id=:'a';
select lives_ok(format('select amux.assert_snapshot_current(%L,%L)',:'actor',:'s'),'rename and pointer change');
delete from amux.app_api_enrollments where app_id=:'a' and environment_id=:'gw2';
delete from amux.app_environment_gateways where gateway_environment_id=:'gw2';
insert into amux.app_environment_gateways values (:'a',:'ea',:'gw2');
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state)
 values(:'gw2',:'team',:'a','caller','ready');
select throws_ok(format('select amux.assert_snapshot_current(%L,%L)',:'actor',:'s'),'PT409',null,'remove/readd gateway');
select is((select count(*) from amux.app_environment_gateway_audit where app_id=:'a'),1::bigint,'removal audited');
insert into amux.app_member_access(app_id,member_id,permission_level) values (:'a',:'bob','write');
select amux.read_environment_snapshot(:'bob',:'a',:'ea') s \gset
delete from amux.app_member_access where app_id=:'a' and member_id=:'bob';
insert into amux.app_member_access(app_id,member_id,permission_level) values (:'a',:'bob','write');
select throws_ok(format('select amux.assert_snapshot_current(%L,%L)',:'bob',:'s'),'PT409',null,'remove/readd member');
select amux.read_environment_snapshot(:'bob',:'a',:'ea') s \gset
insert into amux.app_delegations(delegate_user_id,principal_user_id)
select :'admin',user_id from amux.actors where id=:'bob';
delete from amux.app_delegations where delegate_user_id=:'admin';
select throws_ok(format('select amux.assert_snapshot_current(%L,%L)',:'bob',:'s'),'PT409',null,'owner delegation changed');
select binding_revision rev from amux.app_environments where id=:'ea' \gset
update amux.app_environments set branch='test' where id=:'ea';
update amux.app_environments set protected=true where id=:'ea';
update amux.app_environments set frozen=true where id=:'ea';
update amux.app_environments set lifecycle='recycled' where id=:'ea';
select is((select binding_revision from amux.app_environments where id=:'ea'),:rev+4::bigint,'four binding transitions');
select ok(amux.read_environment_snapshot(:'bob',:'a',:'ea') @> '{"frozen":true,"protected":true,"lifecycle":"recycled","effectiveRole":"none"}','policy facts');
select is(amux.read_environment_snapshot(:'actor',:'b',:'eb')->>'bindingRevision','1','unrelated app unchanged');
savepoint delegate;
insert into amux.app_delegations(delegate_user_id,principal_user_id)
select user_id,:'admin' from amux.actors where id=:'bob';
select amux.read_environment_snapshot(:'bob',:'b',:'eb') inherited \gset
select is(:'inherited'::jsonb->>'effectiveRole','admin','native delegation without direct grant');
update amux.members set status='disabled' where id=:'bob';
update amux.members set status='active' where id=:'bob';
select throws_ok(format('select amux.assert_snapshot_current(%L,%L)',:'bob',:'inherited'),'PT409',null,'delegate status ABA');
rollback to delegate;
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state)
 values(:'env',:'team',:'b','provider','ready');
select throws_ok(format('delete from amux.app_environment_gateways where app_id=%L',:'b'),'23503',null,'live enrollment blocks removal');
select amux.read_environment_snapshot(:'actor',:'b',:'eb') ready \gset
select is(:'ready'::jsonb->>'frozen','false','verified role and initial mapping agree');
update amux.app_api_enrollments set state='suspended' where app_id=:'b';
select is(amux.read_environment_snapshot(:'actor',:'b',:'eb')->>'frozen','true','suspended role blocks association');
update amux.app_api_enrollments set state='ready' where app_id=:'b';
select throws_ok(format('select amux.assert_snapshot_current(%L,%L)',:'actor',:'ready'),'PT409',null,'suspension ABA');
insert into amux.app_api_stage_one_routes(id,environment_id,team_id,target_app_id,method,path,enabled,version,
 desired_generation,created_by,updated_by)
 values(gen_random_uuid(),:'gw2',:'team',:'b','GET','/internal/api/v1/orders',false,1,1,:'admin',:'admin');
select is(amux.read_environment_snapshot(:'actor',:'b',:'eb')->>'frozen','true','route without matching enrollment freezes API facts');
delete from amux.app_api_stage_one_routes where target_app_id=:'b';
savepoint withdrawal;
delete from amux.app_api_enrollments where app_id=:'b';
select is(amux.read_environment_snapshot(:'actor',:'b',:'eb')->'gatewayEnvironmentIds','[]'::jsonb,'last enrollment withdrawn');
rollback to withdrawal;
insert into amux.app_environment_cutovers(app_id,generation,initial_id,deployment,run_id,phase,
 source_revision,target_revision,api_revision,result_revision,activity_revision)
 values(:'b',1,:'eb','dev','fixture','active','s','t','a','r','v');
select amux.read_environment_snapshot(:'actor',:'b',:'eb') before_stop \gset
update amux.app_environment_cutovers set frozen=true where app_id=:'b';
select ok((amux.read_environment_snapshot(:'actor',:'b',:'eb')->>'frozen')::boolean,'A1 freeze honored');
select is((amux.read_environment_snapshot(:'actor',:'b',:'eb')->>'bindingRevision')::bigint,
  (:'before_stop'::jsonb->>'bindingRevision')::bigint+1,'A1 freeze advances effective revision');
select * from finish();
rollback;
