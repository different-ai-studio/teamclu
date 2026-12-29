begin;
select no_plan();
select has_function('amux','environment_operation',array['uuid','uuid','uuid','text','jsonb'],'environment operation RPC');
-- Begin B1 race fixture
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_1b.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','initial','main') returning id ea \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','initial','main') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select pg_temp.cutover(true,pg_temp.secret_check_id());
insert into amux.app_env_vars(app_id,key,value) values(:'a','COLOR','blue');
insert into amux.app_env_vars(app_id,key,value) values(:'a','AUTH_TOKEN','plain'),(:'a','CONFIG','Bearer abcdef');
select amux.copy_environment_variable(:'admin',:'a',:'ea',null,null,null)->'items' pilot \gset
select is(jsonb_array_length(:'pilot'::jsonb),1,'pilot filters sensitive keys and values');
select ok(not (:'pilot'::jsonb->0 ? 'value'),'pilot metadata only');
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset
-- End B1 race fixture
select has_function('amux','copy_environment_variable',array['uuid','uuid','uuid','uuid','text','timestamptz'],'single-key atomic copy');
select ok(not has_function_privilege('authenticated','amux.copy_environment_variable(uuid,uuid,uuid,uuid,text,timestamptz)','execute'),'private RPC');
select amux.copy_environment_variable(:'admin',:'a',:'ea',null,null,null)->'items'->0->>'version' ver \gset
select is(:'pilot'::jsonb->0->>'version',:'ver','registration preserves the reviewed source timestamp');
select format('select amux.copy_environment_variable(%L,%L,%L,%L,%L,%L)',:'admin',:'a',:'ea',:'et','COLOR',:'ver') attempt \gset
savepoint collision;
-- The other writer commits after selection but wins the destination key.
select amux.environment_operation(:'admin',:'a',:'et','put','{"key":"COLOR","is_secret":true,"ciphertext":"sealed"}');
select throws_ok(:'attempt','PT409',null,'concurrent secret wins');
select is((select ciphertext from amux.app_environment_variables where environment_id=:'et' and key='COLOR' and is_secret),'sealed','ciphertext intact');
rollback to collision;
savepoint change;
update amux.app_environment_variables set is_secret=true,value=null,ciphertext='sealed' where environment_id=:'ea';
select throws_ok(:'attempt','PT409',null,'classification change even with same version');
rollback to change;
update amux.app_environment_variables set value='Bearer token' where environment_id=:'ea';
select throws_ok(:'attempt','PT409',null,'sensitive plain value excluded');
rollback to change;
update amux.app_environment_variables set updated_at=updated_at+interval '1 microsecond' where environment_id=:'ea';
select throws_ok(:'attempt','PT409',null,'source revision change');
rollback to change;
\set member '00000000-0000-0010-0000-000000000402'
\set caller '00000000-0000-0010-0000-000000000202'
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'a',:'member','write');
select format('select amux.copy_environment_variable(%L,%L,%L,%L,%L,%L)',:'caller',:'a',:'ea',:'et','COLOR',:'ver') delegated \gset
select throws_ok(:'delegated','PT403',null,'destination requires admin');
select amux.set_app_environment_permission(:'admin',:'a',id,:'member','admin',binding_revision) from amux.app_environments where id=:'et';
select amux.set_app_environment_permission(:'admin',:'a',id,:'member','none',binding_revision) from amux.app_environments where id=:'ea';
select throws_ok(:'delegated','PT404',null,'source access revoked');
select is((select count(*) from amux.app_environment_variables where environment_id=:'et'),0::bigint,'all rejected writes leave target untouched');
select lives_ok(:'attempt','ordinary key copied');
select is((select value from amux.app_environment_variables where environment_id=:'et' and key='COLOR'),'blue','current value copied');
select throws_ok(:'attempt','PT409',null,'never replace an existing ordinary variable');
select * from finish();
rollback;
