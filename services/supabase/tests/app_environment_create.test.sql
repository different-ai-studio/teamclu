-- a1_create
begin;
select plan(14);
\set org '00000000-0000-0000-00a1-000000000001'
\set team '00000000-0000-0000-00a1-000000000002'
\set creator '00000000-0000-0000-00a1-000000000003'
\set actor '00000000-0000-0000-00a1-000000000004'
\set a '00000000-0000-0000-00a1-000000000005'
\set b '00000000-0000-0000-00a1-000000000006'
insert into public.orgs(id,name) values (:'org','Identity');
insert into auth.users(id,email,aud,role,instance_id)
values (:'creator','a1@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.teams(id,slug,name,oid) values (:'team','a1-identity','A1',:'org');
insert into amux.actors(id,team_id,actor_type,user_id,display_name)
values (:'actor',:'team','member',:'creator','A1');
insert into amux.members(id,status) values (:'actor','active');
set local role authenticated;
select set_config('request.jwt.claims',json_build_object('sub',:'creator','role','authenticated')::text,true);
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,visibility,function_naming_mode)
values (:'a',:'team',:'actor','A','a1-a','static_web',:'org','personal','app_code');
select ok((select function_naming_mode='app_code' and default_environment_id is null
  from amux.apps where id=:'a'),'off by default');
select throws_ok(format('insert into amux.apps(team_id,created_by_actor_id,name,slug,type,org_id,visibility,function_naming_mode)
  values (%L,%L,%L,%L,%L,%L,%L,%L)',:'team',:'actor','B','a1-b','static_web',:'org','personal','environment_code'),
  '42501',null,'client cannot choose environment mode');
select throws_ok('update amux.app_environment_creation set enabled=true','42501',null,'client cannot enable');
-- See QUARANTINE.md: the CI image crashes on denied EXECUTE calls.
select ok(not has_function_privilege('authenticated','amux.create_initial_environment(uuid)','execute')
  and not has_function_privilege('anon','amux.create_initial_environment(uuid)','execute'),'client cannot register');
reset role;

set local role service_role;
update amux.app_environment_creation set enabled=true;
select throws_ok(format('select amux.create_initial_environment(%L)',:'a'),'55000',null,'old app needs migration');
reset role;
set local role authenticated;
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,visibility,function_naming_mode,provision_status)
values (:'b',:'team',:'actor','B','a1-b','static_web',:'org','personal','app_code','ready');
select ok((select function_naming_mode='environment_code' and app_code like 'a-%'
  and default_environment_id=default_work_environment_id and multi_environment_enabled_at is null
  and git_remote_url is null and provision_status='ready' from amux.apps where id=:'b'),'Local Only retains App Code');
select throws_ok(format('update amux.apps set function_naming_mode=%L where id=%L','legacy',:'b'),
  '23514',null,'mode immutable');
reset role;
select ok((select e.name='default' and e.branch is null and e.current_deployment_id is null
  and e.latest_attempt_id is null and e.code ~ '^e-[0-9a-hjkmnp-tv-z]{12}$' and e.lifecycle='active'
  from amux.app_environments e join amux.apps a on a.default_environment_id=e.id
  where a.id=:'b' and e.id=(amux.lock_initial_environment(a.id)).id),'fenced clean initial environment');
select is(amux.create_initial_environment(:'b'),amux.initial_app_environment(:'b'),'retry stable');
select is((select count(*) from amux.app_environments where app_id=:'b'),1::bigint,'single environment');
select is(amux.initial_app_environment(:'a'),null::uuid,'old app unchanged');
create temporary sequence a1_retry;
-- The allocator may run as a separate non-login function owner.
do $$ begin
  execute format('grant usage on sequence pg_temp.a1_retry to %I',
    (select pg_get_userbyid(proowner) from pg_proc where oid='amux.create_initial_environment(uuid)'::regprocedure));
end $$;
create or replace function amux.new_environment_code() returns text language sql volatile
set search_path=pg_catalog as $$
  select case when nextval('pg_temp.a1_retry')=2 then 'e-xxxxxxxxxxxx'
    else (select code from amux.app_environments order by created_at,id limit 1) end
$$;
insert into amux.apps(team_id,created_by_actor_id,name,slug,type,org_id,visibility)
values (:'team',:'actor','C','a1-c','static_web',:'org','personal');
select is((select last_value from a1_retry),2::bigint,'omitted mode cannot bypass allocation, retry collision');
select throws_ok(format('insert into amux.apps(team_id,created_by_actor_id,name,slug,type,org_id,visibility)
  values (%L,%L,%L,%L,%L,%L,%L)',:'team',:'actor','D','a1-d','static_web',:'org','personal'),
  '23505','environment code allocation exhausted','bounded retries');
select ok(not exists(select from amux.apps where slug='a1-d'),'failed allocation rolls back app');
select * from finish();
rollback;
