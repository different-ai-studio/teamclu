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
select is(amux.read_app_environment_resources(:'a',:'ea')->'app'->>'fc_function_name','receipt-a','initial function unchanged');
select is(amux.read_app_environment_resources(:'b',:'et'),null,'no cross app read');
select throws_ok(format('select pg_temp.op(%L,''put'',%L)',:'et','{"key":"TEAMCLU_APP_ENVIRONMENT_ID","value":"forged","is_secret":false}'),'23514',null,'reserved key');
select pg_temp.start(:'et','test') f \gset
select (:'f'::jsonb->>'operationId') op,(:'f'::jsonb->>'generation') g \gset
select is(jsonb_typeof(amux.read_environment_deploy_target(:'f')->'generation'),'string','bigint returned exactly');
select is(amux.read_environment_deploy_target(:'f')->>'initial','false','target bound to secondary');
select throws_ok(format('select amux.read_environment_deploy_target(%L)',:'f'::jsonb||jsonb_build_object('environmentId',:'ea')),'55000',null,'mixed operation rejected');
select pg_temp.op(:'et','upload',:'f'::jsonb||jsonb_build_object('archiveAttemptId',:'f'::jsonb->>'attemptId'));
select jsonb_build_object('purpose','artifact','prefix','env-deployments/'||:'et'||'/','account','123','region','cn-hangzhou','bucket','archive','profile',null) pin \gset
select throws_ok(format('select amux.reserve_environment_storage(%L,%L,%L,%L,%L)',:'a',:'et',:'g',:'pin'::jsonb||'{"prefix":"apps/"}',:'op'),'55000',null,'forged archive prefix');
select lives_ok(format('select amux.reserve_environment_storage(%L,%L,%L,%L,%L)',:'a',:'et',:'g',:'pin',:'op'),'archive reserved');
select pg_temp.op(:'et','uploaded',:'f'::jsonb||jsonb_build_object('fc_function_name',:'n','fc_region','cn-hangzhou'));
select throws_ok(format('select amux.reserve_environment_function(%L,%L,''123'',''cn-hangzhou'',''receipt-a'',null)',:'op',:'g'),'55000',null,'no shared function');
select lives_ok(format('select amux.reserve_environment_function(%L,%L,''123'',''cn-hangzhou'',%L,null)',:'op',:'g',:'n'),'pin e- address');
select jsonb_build_object('account','123','region','cn-hangzhou','profile',null,'instance','db','endpoints','host:5432/host:5432',
 'database','tc_org_00000000000000100000000000000001','schema','env_'||:'suffix','role','env_'||:'suffix','reader','env_sql_'||:'suffix') dbpin \gset
select throws_ok(format('select amux.reserve_environment_database(%L,%L,%L)',:'op',:'g',:'dbpin'::jsonb||'{"role":"app_forged"}'),'55000',null,'no substituted login');
select lives_ok(format('select amux.reserve_environment_database(%L,%L,%L)',:'op',:'g',:'dbpin'),'pin isolated database');
select pg_temp.op(:'et','claim',:'f'::jsonb||jsonb_build_object('requestHash',repeat('a',64),'revision','abc'));
select ok(not has_function_privilege('authenticated','amux.environment_runtime_secret(jsonb,text,jsonb)','execute'),'private credentials');
select throws_ok(format('select amux.environment_runtime_secret(%L,''action_token'',null)',:'f'::jsonb||'{"token":"wrong"}'),'55000',null,'wrong token');
select throws_ok(format('select amux.environment_runtime_secret(%L,''oauth_client_secret'',null)',:'f'),'55000',null,'no application credential');
insert into amux.app_secrets(app_id,app_environment_id,kind,encryption_version,ciphertext) values(:'a',:'ea','action_token',2,'original');
select amux.environment_runtime_secret(:'f','action_token',jsonb_build_object('id',gen_random_uuid(),'ciphertext','sealed')) s \gset
select is(amux.environment_runtime_secret(:'f','action_token',jsonb_build_object('id',gen_random_uuid(),'ciphertext','other'))->>'id',:'s'::jsonb->>'id','same id on retry');
select is((select ciphertext from amux.app_secrets where app_environment_id=:'ea' and kind='action_token'),'original','initial untouched');
select is((select count(*) from amux.app_secrets where app_id=:'a' and kind='action_token'),2::bigint,'two identities');
update amux.app_secrets set revoked_at=now() where id=(:'s'::jsonb->>'id')::uuid;
select throws_ok(format('select amux.environment_runtime_secret(%L,''action_token'',null)',:'f'),'55000',null,'revoked credential rejected');
update amux.app_environments set frozen=true where id=:'et';
select throws_ok(format('select amux.environment_runtime_secret(%L,''storage_token'',null)',:'f'),'55000',null,'stale fence');
select * from finish();
rollback;
