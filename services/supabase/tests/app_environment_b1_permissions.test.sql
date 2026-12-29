begin;
select no_plan();
select has_table('amux','app_environment_permissions','B1 overrides installed');
\set org '00000000-0000-0000-00b1-000000000001'
\set team '00000000-0000-0000-00b1-000000000002'
\set creator '00000000-0000-0000-00b1-000000000003'
\set actor '00000000-0000-0000-00b1-000000000004'
\set app '00000000-0000-0000-00b1-000000000005'
\set prod '00000000-0000-0000-00b1-000000000006'
\set test '00000000-0000-0000-00b1-000000000007'
\set bob '00000000-0000-0000-00b1-000000000008'
\set bob_user '00000000-0000-0000-00b1-000000000009'
\set agent '00000000-0000-0000-00b1-000000000010'
\set agent_user '00000000-0000-0000-00b1-000000000011'
\set other_team '00000000-0000-0000-00b1-000000000012'
\set other '00000000-0000-0000-00b1-000000000013'
insert into public.orgs(id,name) values (:'org','Access');
insert into auth.users(id,email,aud,role,instance_id)
select id::uuid,id||'@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000'
from unnest(array[:'creator',:'bob_user',:'agent_user']) id;
insert into amux.teams(id,slug,name,oid) values (:'team','b1-access','B1',:'org'),(:'other_team','b1-other','other',:'org');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values
(:'actor',:'team','member',:'creator','Alice'),(:'bob',:'team','member',:'bob_user','Bob'),
(:'other',:'other_team','member',:'bob_user','Bob'),(:'agent',:'team','agent',:'agent_user','Assistant');
insert into amux.members(id,status) values (:'actor','active'),(:'bob','active'),(:'other','active');
insert into amux.agents(id,owner_member_id,status) values (:'agent',:'bob','active');
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,visibility)
values (:'app',:'team',:'actor','A','b1-a','static_web',:'org','personal');
insert into amux.app_member_access(app_id,member_id,permission_level) values (:'app',:'bob','write');
insert into amux.app_environments(id,app_id,name) values (:'prod',:'app','Prod'),(:'test',:'app','Test');
insert into amux.app_environment_migrations(app_id,initial_environment_id,source_revision,phase)
values (:'app',:'prod','r1','active');

select ok(not has_function_privilege('authenticated','amux.list_app_environment_permissions(uuid,uuid)','execute'),'service only');
update amux.app_environments set binding_revision=9007199254740992 where id=:'prod';
update amux.app_environments set frozen=true where id=:'prod';
select amux.set_app_environment_permission(:'creator',:'app',:'test',:'bob','admin',0);
select throws_ok(format('select amux.list_app_environment_permissions(%L,%L)',:'bob_user',:'app'),'PT403',null,'environment admin cannot list grants');
select throws_ok(format('select amux.list_app_environment_permissions(%L,%L)',:'other',:'app'),'PT404',null,'unknown caller');
select is(amux.list_app_environment_permissions(:'creator',:'app'),jsonb_build_array(
  jsonb_build_object('appEnvironmentId',:'prod','name','Prod','memberId',:'bob','level','inherit','effectiveRole','write','bindingRevision','9007199254740993','editable',false),
  jsonb_build_object('appEnvironmentId',:'test','name','Test','memberId',:'bob','level','admin','effectiveRole','admin','bindingRevision','1','editable',true)
),'direct members only, frozen status, exact revision and effective role');
update amux.app_environments set frozen=false where id=:'prod';
update amux.app_member_access set permission_level='admin' where app_id=:'app' and member_id=:'bob';
select amux.set_app_environment_permission(:'creator',:'app',:'prod',:'bob','none',binding_revision)
from amux.app_environments where id=:'prod';
select is(jsonb_array_length(amux.list_app_environment_permissions(:'bob_user',:'app')),1,'hidden environment excluded');
select throws_ok(format('select amux.list_app_environment_permissions(%L,%L)',:'agent_user',:'app'),'PT403',null,'delegated admin denied');
update amux.app_environments set lifecycle='recycled' where id=:'test';
select is(jsonb_array_length(amux.list_app_environment_permissions(:'creator',:'app')),1,'recycled environment excluded');
delete from amux.app_member_access where app_id=:'app' and member_id=:'bob';
select is(amux.list_app_environment_permissions(:'creator',:'app'),'[]'::jsonb,'removed member disappears');
select * from finish();
rollback;
