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

select is(amux.effective_environment_role(:'bob',:'app',:'prod'),'write','inherit application role');
select is(amux.effective_environment_role(:'other',:'app',:'prod'),'none','same user, other team');
select is(amux.effective_environment_role(:'actor',:'app',:'prod'),'admin','creator');
select is(amux.set_app_environment_permission(:'creator',:'app',:'test',:'bob','admin',0)->>'bindingRevision','1','upgrade');
select is(amux.set_app_environment_permission(:'creator',:'app',:'prod',:'bob','none',0)->>'bindingRevision','1','deny');
select is(amux.effective_environment_role(:'bob',:'app',:'prod'),'none','explicit deny wins');
select is(amux.effective_environment_role(:'bob',:'app',:'test'),'admin','Test admin');
select is(amux.effective_environment_role(:'agent',:'app',:'test'),'admin','inherits owner upgrade');
select is(amux.effective_environment_role(:'agent',:'app',:'prod'),'none','owner deny follows delegation');
select is((select level from amux.app_access_for_user(:'app',:'bob_user')),'write','Git rights unchanged');
select throws_ok(format('select amux.set_app_environment_permission(%L,%L,%L,%L,%L,1)',
  :'bob_user',:'app',:'test',:'bob','write'),'PT403',null,'environment admin cannot manage access');
select throws_ok(format('select amux.set_app_environment_permission(%L,%L,%L,%L,%L,0)',
  :'creator',:'app',:'test',:'bob','write'),'PT409',null,'stale revision');
select throws_ok(format('select amux.set_app_environment_permission(%L,%L,%L,%L,%L,1)',
  :'creator',:'app',:'test',:'other','write'),'PT404',null,'cross-team grantee');
select ok(not has_table_privilege('authenticated','amux.app_environment_permissions','insert'),'no direct writes');
select ok(not has_function_privilege('authenticated','amux.set_app_environment_permission(uuid,uuid,uuid,uuid,text,bigint)','execute'),'no caller RPC');
set local role authenticated;
select set_config('request.jwt.claim.sub',:'bob_user',true);
select is((select array_agg(id) from amux.app_environments where app_id=:'app'),array[:'test'::uuid],'RLS hides Prod');
reset role;

update amux.app_member_access set permission_level='admin' where app_id=:'app' and member_id=:'bob';
select is(amux.effective_environment_role(:'bob',:'app',:'prod'),'none','app admin remains denied at runtime');
select throws_ok(format('select amux.set_app_environment_permission(%L,%L,%L,%L,%L,1)',
  :'agent_user',:'app',:'test',:'bob','read'),'PT403',null,'delegated admin cannot manage access');
select amux.set_app_environment_permission(:'bob_user',:'app',:'prod',:'bob','read',binding_revision)
from amux.app_environments where id=:'prod';
select is(amux.effective_environment_role(:'bob',:'app',:'prod'),'read','direct admin manages even when downgraded');
select amux.set_app_environment_permission(:'creator',:'app',:'test',:'bob','inherit',binding_revision)
from amux.app_environments where id=:'test';
select is((select count(*) from amux.app_environment_permissions where app_environment_id=:'test'),0::bigint,'inherit removes override');
select is((select count(*) from amux.app_environment_permission_audit where app_id=:'app'),4::bigint,'only successful changes audited');
delete from amux.app_member_access where app_id=:'app' and member_id=:'bob';
select is(amux.effective_environment_role(:'agent',:'app',:'test'),'none','revocation reaches agent');
insert into amux.app_member_access(app_id,member_id,permission_level) values (:'app',:'bob','write');
select is(amux.effective_environment_role(:'bob',:'app',:'prod'),'write','old override never restored');
insert into amux.app_member_access(app_id,member_id,permission_level) values (:'app',:'agent','read');
select amux.set_app_environment_permission(:'creator',:'app',:'test',:'agent','none',binding_revision)
from amux.app_environments where id=:'test';
select is(amux.effective_environment_role(:'agent',:'app',:'test'),'none','direct deny blocks inherited write');
select is(amux.effective_environment_role(:'agent',:'app',:'prod'),'write','other environment keeps owner inheritance');
select is((select previous_level||':'||new_level from amux.app_environment_permission_audit
  where member_id=:'agent' and changed_by=:'actor'),'inherit:none','audit includes actor and before/after');
update amux.app_environments set lifecycle='recycled' where id=:'test';
select is(amux.effective_environment_role(:'bob',:'app',:'test'),'none','recycled environments are inaccessible');
select throws_ok(format('select amux.set_app_environment_permission(%L,%L,%L,%L,%L,1)',
  :'creator',:'app',:'test',:'bob','write'),'PT404',null,'recycled environment rejects overrides');
-- Direct calls to the authenticated policy helper must reveal no more than RLS.
\set single '00000000-0000-0000-00b1-000000000014'
\set initial '00000000-0000-0000-00b1-000000000015'
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,visibility)
values (:'single',:'other_team',:'other','Single','b1-single','static_web',:'org','personal');
insert into amux.app_environments(id,app_id,name) values (:'initial',:'single','default');
set local role authenticated;
select set_config('request.jwt.claim.sub',:'creator',true);
select is(amux.caller_environment_visible(:'single',:'initial'),false,'other team private single app is hidden');
select set_config('request.jwt.claim.sub',:'bob_user',true);
select is(amux.caller_environment_visible(:'single',:'initial'),true,'legacy creator sees real environment');
select is(amux.caller_environment_visible(:'single',:'prod'),false,'legacy creator cannot mix app and environment');
select is(amux.caller_environment_visible(:'single',gen_random_uuid()),false,'missing identity hidden');
reset role;

-- Simulate the gap between deleting app_member_access and removeUserGrant.
update amux.app_member_access set permission_level='admin' where app_id=:'app' and member_id=:'bob';
update amux.app_grants set source='native',legacy_member_id=null
  where app_id=:'app' and principal_user_id=:'bob_user';
select is(amux.effective_environment_role(:'bob',:'app',:'prod'),'admin','matching native grant works');
select amux.set_app_environment_permission(:'bob_user',:'app',:'prod',:'bob','none',binding_revision)
from amux.app_environments where id=:'prod';
select is(amux.effective_environment_role(:'bob',:'app',:'prod'),'none','deny before removal');
delete from amux.app_member_access where app_id=:'app' and member_id=:'bob';
select is((select level from amux.app_grants where app_id=:'app' and principal_user_id=:'bob_user'),
  'admin','native admin still present during two-step revocation');
select is(amux.effective_environment_role(:'bob',:'app',:'prod'),'none','residual native grant cannot resurrect denied rights');
select is(amux.effective_environment_role(:'agent',:'app',:'prod'),'read','agent retains direct read only');
select throws_ok(format('select amux.set_app_environment_permission(%L,%L,%L,%L,%L,%s)',
  :'bob_user',:'app',:'prod',:'agent','admin',binding_revision),'PT404',null,'removed admin cannot grant')
from amux.app_environments where id=:'prod';
insert into amux.app_member_access(app_id,member_id,permission_level) values (:'app',:'bob','read');
select is(amux.effective_environment_role(:'bob',:'app',:'prod'),'none','mismatched grant fails closed until projection settles');
select throws_ok(format('select amux.set_app_environment_permission(%L,%L,%L,%L,%L,%s)',
  :'bob_user',:'app',:'prod',:'agent','admin',binding_revision),'PT404',null,'stale admin cannot manage after read-only rejoin')
from amux.app_environments where id=:'prod';
update amux.app_grants set level='read' where app_id=:'app' and principal_user_id=:'bob_user';
select is(amux.effective_environment_role(:'bob',:'app',:'prod'),'read','matching rejoined member gets new role');
update amux.app_environments set frozen=true where id=:'prod';
select throws_ok(format('select amux.set_app_environment_permission(%L,%L,%L,%L,%L,%s)',
  :'creator',:'app',:'prod',:'bob','none',binding_revision),'PT409',null,'frozen environment rejects permission writes')
from amux.app_environments where id=:'prod';
select * from finish();
rollback;
