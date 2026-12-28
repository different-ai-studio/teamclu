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
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset
-- End B1 race fixture
create function pg_temp.op(e uuid,action text,body jsonb default '{}') returns jsonb language sql as $$
 select amux.environment_operation('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',e,action,body)
$$;
create function pg_temp.start(e uuid,k text,kind text default 'deploy') returns jsonb language sql as $$
 select pg_temp.op(e,'begin',jsonb_build_object('kind',kind,'expectedRevision',pg_temp.op(e,'read')->>'revision',
  'idempotencyKey',k,'token',k||e::text,'attemptId',gen_random_uuid(),'revision','abc'))
$$;
select code n,replace(id::text,'-','') suffix from amux.app_environments where id=:'et' \gset
select is(amux.read_app_environment_resources(:'a',:'et')->'app'->>'function_naming_mode','environment_code','secondary gets own runtime');
create function pg_temp.claim(e uuid,f jsonb,n text) returns jsonb language plpgsql as $$
begin
 perform pg_temp.op(e,'upload',f);
 perform pg_temp.op(e,'uploaded',f||jsonb_build_object('fc_function_name',n,'fc_region','cn-hangzhou'));
 perform amux.pin_environment_address(e,'123','cn-hangzhou',n,null,(f->>'generation')::bigint);
 return f||jsonb_build_object('requestHash',repeat('a',64),'revision','abc');
end $$;
create function pg_temp.result(n text) returns jsonb language sql as $$
 select jsonb_build_object('status','succeeded','deployment',jsonb_build_object('runtime','container','fc_endpoint','https://fixture.invalid','fc_status','live','git_commit_sha','abc'),
 'functionBinding',jsonb_build_object('name',n,'id',n,'triggerId','http-'||n,'account','123','region','cn-hangzhou'))
$$;
select ok(not has_function_privilege('authenticated','amux.runtime_entry(uuid,uuid,uuid)','execute'),'private snapshot');
select is(amux.runtime_entry(:'a',:'et',null),null,'no receipt');
select pg_temp.claim(:'et',pg_temp.start(:'et','test'),:'n') c \gset
select pg_temp.op(:'et','claim',:'c');
select pg_temp.op(:'et','finish',:'c'::jsonb||pg_temp.result(:'n'));
update amux.apps set default_environment_id=:'et' where id=:'a';
select is(amux.runtime_entry(:'a',:'et',null)->>'fc_function_name',:'n','own FC');
select is(amux.runtime_entry(:'b',:'et',null),null,'wrong app');
select is(amux.runtime_entry(:'a',:'et',gen_random_uuid()),null,'visitor has no grant');
select is(amux.runtime_entry(:'a',:'et','00000000-0000-0010-0000-000000000201')->>'id',:'a','member allowed');
select is(amux.runtime_entry(:'a',null,null),null,'legacy lookup cannot select test via default');
update amux.app_environments set frozen=true where id=:'et';
select is(amux.runtime_entry(:'a',:'et',null),null,'frozen');
update amux.app_environments set frozen=false where id=:'et';
select isnt(amux.runtime_entry(:'a',:'et',null)->>'session_version','0','old sessions invalid after thaw');
update amux.app_environment_runtime set projection=projection||'{"fc_status":"uninstalled"}' where environment_id=:'et';
select is(amux.runtime_entry(:'a',:'et',null),null,'offline');
select ok(amux.entry_session_active(:'et','session',false),'session active');
select ok(not amux.entry_session_active(:'et','session',true),'logout');
select ok(not amux.entry_session_active(:'et','session',false),'replay refused');
select ok(amux.entry_session_active(:'ea','session',false),'other environment untouched');
select ok(not has_function_privilege('authenticated','amux.entry_session_active(uuid,text,boolean)','execute'),'logout private');
select is(amux.runtime_entry(:'b',null,null)->>'app_environment_id',:'eb','single environment A2 legacy runtime');
select * from finish();
rollback;
