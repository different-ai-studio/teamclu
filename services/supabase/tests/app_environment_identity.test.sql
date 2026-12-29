-- a1_identity · M1 / T01, T08. All identifiers and resources are synthetic.
begin;
select plan(48);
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

select has_table('amux','app_environments','a1_identity installed');
select is(amux.initial_app_environment(:'a'),null::uuid,'no implicit registration');
select ok((select default_environment_id is null and default_work_environment_id is null
  and multi_environment_enabled_at is null from amux.apps where id=:'a'),'legacy app unchanged');

set local role service_role;
insert into amux.app_environments(id,app_id,name,code) values
(:'first',:'a','default','e-0123456789ab'),(:'other',:'b','default','e-cdefghjkmnpq');
insert into amux.app_environment_migrations(app_id,initial_environment_id,source_revision,phase)
values (:'a',:'first','r1','shadow');
update amux.apps set default_environment_id=:'first',default_work_environment_id=:'first' where id=:'a';
reset role;

select throws_ok(format('insert into amux.app_environments(app_id,name,code) values (%L,%L,%L)',
  :'b','duplicate','e-0123456789ab'),'23505',null,'code unique across apps');
select throws_ok(format('insert into amux.app_environments(app_id,name,code) values (%L,%L,%L)',
  :'b','bad','e-iiiiiiiiiiii'),'23514',null,'reject non-Crockford codes');
select throws_ok(format('update amux.app_environments set %I=%L where id=%L',col,val,:'other'),
  '23514',null,'immutable '||col) from (values
  ('id',:'second'),('app_id',:'a'),('code','e-zzzzzzzzzzzz')) x(col,val);
select throws_ok(format('update amux.apps set %I=%L where id=%L',col,:'other',:'a'),
  '23503',null,'cross-app '||col) from (values ('default_environment_id'),('default_work_environment_id')) x(col);
select throws_ok(format('insert into amux.app_environment_migrations(app_id,initial_environment_id,source_revision)
  values (%L,%L,%L)',:'b',:'first','r1'),'23503',null,'initial mapping belongs to app');
select throws_ok(format('update amux.app_environment_migrations set phase=%L where app_id=%L','unknown',:'a'),
  '23514',null,'reject unknown phase');

update amux.app_environments set name='renamed' where id=:'first';
insert into amux.app_environments(id,app_id,name) values (:'second',:'a','default');
update amux.apps set default_environment_id=:'second',default_work_environment_id=:'second' where id=:'a';
select is(amux.initial_app_environment(:'a'),:'first'::uuid,'rename and new defaults never move initial mapping');
select throws_ok(format('update amux.app_environment_migrations set initial_environment_id=%L where app_id=%L',
  :'second',:'a'),'23514',null,'initial mapping fixed');
select throws_ok(format('delete from amux.app_environments where id=%L',:'first'),
  '23503',null,'initial environment cannot disappear while mapped');
select throws_ok(format('delete from amux.app_environment_migrations where app_id=%L',:'a'),
  '23514',null,'cannot reset initial mapping via delete');

insert into amux.app_environment_deployments(id,environment_id,status,verified_at)
values (:'serving',:'first','succeeded',now()),(:'failed',:'first','failed',null);
update amux.app_environments set current_deployment_id=:'serving',latest_attempt_id=:'failed' where id=:'first';
select throws_ok(format('update amux.app_environments set %I=%L where id=%L',col,:'serving',:'second'),
  '23503',null,'same app, wrong environment '||col) from (values ('current_deployment_id'),('latest_attempt_id')) x(col);
select throws_ok(format('update amux.app_environments set current_deployment_id=%L where id=%L',:'failed',:'first'),
  '23503',null,'failed attempt cannot serve');
select throws_ok(format('update amux.app_environment_deployments set verified_at=null where id=%L',:'serving'),
  '23503',null,'cannot invalidate serving deployment');

insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator)
values (:'first','fc','account-a','cn-hangzhou','function/a1');
select throws_ok(format('insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator)
  values (%L,%L,%L,%L,%L)',:'other','fc','account-a','cn-hangzhou','function/a1'),
  '23505',null,'exclusive resource cannot be claimed twice');
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator)
values (:'other','fc','account-b','cn-hangzhou','function/a1');

select throws_ok(format('insert into amux.app_environment_bindings
  (environment_id,purpose,account_id,region,resource_locator,is_exclusive)
  values (%L,%L,%L,%L,%L,false)',:'other','alias','account-a','cn-hangzhou','function/a1'),
  '23P01',null,'shared alias cannot overlap exclusive namespace');
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,is_exclusive)
values (:'first','pool','account-a','cn-hangzhou','pool/a1',false),
       (:'other','pool','account-a','cn-hangzhou','pool/a1',false);
select throws_ok(format('update amux.app_environment_bindings set is_exclusive=true
  where environment_id=%L and purpose=%L',:'first','pool'),
  '23P01',null,'cannot privatize shared namespace in use');
select throws_ok(format('insert into amux.app_environment_bindings
  (environment_id,purpose,account_id,region,resource_locator,is_exclusive)
  values (%L,%L,%L,%L,%L,false)',:'first','pool','account-a','cn-hangzhou','pool/a1'),
  '23505',null,'shared binding still unique per environment and purpose');

select ok(not has_table_privilege('authenticated','amux.'||t,'insert,update,delete,truncate')
  and not has_table_privilege('anon','amux.'||t,'select,insert,update,delete,truncate')
  and (t='app_environments' or not has_table_privilege('authenticated','amux.'||t,'select'))
  and (select relrowsecurity from pg_class where oid=('amux.'||t)::regclass),'client boundary '||t)
from (values ('app_environments'),('app_environment_bindings'),('app_environment_migrations'),
  ('app_environment_deployments')) x(t);
select ok(not has_function_privilege('authenticated',f,'execute')
  and not has_function_privilege('anon',f,'execute') and has_function_privilege('service_role',f,'execute'),
  'restricted RPC '||f) from (values ('amux.initial_app_environment(uuid)'),('amux.new_environment_code()'),
  ('amux.insert_app_environment(uuid,text,text)')) x(f);

set local role authenticated;
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-00a1-000000000012","role":"authenticated"}',true);
select is((select count(*) from amux.app_environments where app_id=:'a'),0::bigint,'stranger sees no rows');
select set_config('request.jwt.claims',json_build_object('sub',:'creator','role','authenticated')::text,true);
select is((select count(*) from amux.app_environments where app_id=:'a'),2::bigint,'creator sees own environments');
with changed as (update amux.apps set name='updated' where id=:'a' returning id)
select is((select count(*) from changed),1::bigint,'creator can still edit legacy fields');
select throws_ok(format('update amux.apps set %I=null where id=%L',col,:'a'),
  '42501',null,'no direct update of '||col) from (values ('default_environment_id'),('default_work_environment_id')) x(col);
select throws_ok(format('update amux.apps set multi_environment_enabled_at=now() where id=%L',:'a'),
  '42501',null,'cannot enable multi-environment');
select throws_ok(format('insert into amux.apps(team_id,created_by_actor_id,name,slug,type,org_id,multi_environment_enabled_at)
  values (%L,%L,%L,%L,%L,%L,now())',:'team',:'actor','C','a1-c','static_web',:'org'),
  '42501',null,'cannot set flag at creation');
reset role;

select ok(bool_and(amux.new_environment_code() ~ '^e-[0123456789abcdefghjkmnpqrstvwxyz]{12}$'),
  'lowercase Crockford codes') from generate_series(1,100);
-- Force one collision in this transaction, then return a free code.
create temporary sequence a1_codes;
create or replace function amux.new_environment_code() returns text language sql volatile
set search_path = pg_catalog as $$
  select case nextval('pg_temp.a1_codes') when 1 then 'e-0123456789ab' when 2 then 'e-xxxxxxxxxxxx' else 'e-yyyyyyyyyyyy' end
$$;
select lives_ok(format('select amux.insert_app_environment(%L,%L,null)',:'b','retry'),'retry code collision');
select is((select last_value from a1_codes),2::bigint,'one retry');
select throws_ok(format('select amux.insert_app_environment(%L,%L,null)',:'b','default'),
  '23505',null,'duplicate name is not retried');
select is((select last_value from a1_codes),3::bigint,'duplicate name takes one attempt');

select throws_ok(format('do $block$ begin
  update amux.apps set default_environment_id=%L where id=%L;
  update amux.app_environment_migrations set phase=%L where app_id=%L;
  raise exception ''interrupted'';
end $block$',:'first',:'a','active',:'a'),'P0001','interrupted','interrupted migration');
select is((select default_environment_id from amux.apps where id=:'a'),:'second'::uuid,'default rolled back');
select is((select phase from amux.app_environment_migrations where app_id=:'a'),'shadow','phase rolled back');
delete from amux.apps where id=:'a';
select is((select count(*) from amux.app_environments where app_id=:'a'),0::bigint,'app deletion clears cycles');
select is(amux.initial_app_environment(:'a'),null::uuid,'mapping removed with app');
select * from finish();
rollback;
