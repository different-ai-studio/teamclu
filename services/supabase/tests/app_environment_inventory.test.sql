-- a1_inventory
begin;
select plan(11);
\set org '00000000-0000-0000-00a1-000000000001'
\set team '00000000-0000-0000-00a1-000000000002'
\set creator '00000000-0000-0000-00a1-000000000003'
\set actor '00000000-0000-0000-00a1-000000000004'
\set a '00000000-0000-0000-00a1-000000000005'
\set b '00000000-0000-0000-00a1-000000000006'
\set first '00000000-0000-0000-00a1-000000000007'
\set other '00000000-0000-0000-00a1-000000000008'
\set second '00000000-0000-0000-00a1-000000000009'
\set serving '00000000-0000-0000-00a1-000000000010'
\set failed '00000000-0000-0000-00a1-000000000011'
insert into public.orgs(id,name) values (:'org','Identity');
insert into auth.users(id,email,aud,role,instance_id)
values (:'creator','a1@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.teams(id,slug,name,oid) values (:'team','a1-identity','A1',:'org');
insert into amux.actors(id,team_id,actor_type,user_id,display_name)
values (:'actor',:'team','member',:'creator','A1');
insert into amux.members(id,status) values (:'actor','active');
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,visibility) values
(:'a',:'team',:'actor','A','a1-a','static_web',:'org','personal'),
(:'b',:'team',:'actor','B','a1-b','static_web',:'org','personal');
insert into amux.teams(id,slug,name,oid) values (:'other','a1-other','Other',:'org');
update amux.app_links set team_id=:'other' where app_id=:'b';
select is(amux.app_environment_source_revision(:'b'),null::text,'contradictory link cannot yield a revision');
delete from amux.app_links where app_id=:'b';
select is(amux.app_environment_source_revision(:'b'),null::text,'missing link cannot yield a revision');
select ok(not has_function_privilege('authenticated','amux.app_environment_inventory(uuid)','execute'),'service only');
select ok(not has_function_privilege('anon','amux.app_environment_source_revision(uuid)','execute'),'private digest');
select amux.app_environment_source_revision(:'a') as rev \gset
select matches(:'rev'::text,'^[a-f0-9]{64}$','stable SHA256');
select is(amux.app_environment_source_revision(:'first'),null::text,'unknown');
update amux.apps set default_environment_id=null,updated_at=now() where id=:'a';
select is(amux.app_environment_source_revision(:'a'),:'rev'::text,'shadow writes do not invalidate');
insert into amux.app_env_vars(app_id,key,value) values (:'a','HIDDEN_KEY','never_print');
insert into amux.app_secrets(app_id,kind,ciphertext) values (:'a','storage','never_print');
select isnt(amux.app_environment_source_revision(:'a'),:'rev'::text,'related revision');
select amux.app_environment_source_revision(:'a') as nextrev \gset
insert into amux.app_lifecycle_operations(app_id,kind,token) values (:'a','deploy','never_print');
set local role service_role;
select isnt(amux.app_environment_source_revision(:'a'),:'nextrev'::text,'pending operation');
select doesnt_match(amux.app_environment_inventory(:'a')::text,'never_print|HIDDEN_KEY','private');
select is(amux.app_environment_inventory(:'a')->>'revision',amux.app_environment_source_revision(:'a'),'same view');
select * from finish();
rollback;
