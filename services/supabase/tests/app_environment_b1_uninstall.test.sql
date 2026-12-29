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
select throws_ok(format('select pg_temp.op(%L,''finish'',%L)',:'et',:'c'::jsonb||(pg_temp.result(:'n')#-'{functionBinding,triggerId}')),'55000',null,'missing trigger refused');
select pg_temp.op(:'et','finish',:'c'::jsonb||pg_temp.result(:'n'));
select is((select external_id from amux.app_environment_bindings where environment_id=:'et' and purpose='trigger'),'http-'||:'n','trigger id pinned');
select pg_temp.claim(:'ea',pg_temp.start(:'ea','original'),'receipt-a') m \gset
select pg_temp.op(:'ea','claim',:'m');
select pg_temp.op(:'ea','finish',:'m'::jsonb||pg_temp.result('receipt-a'));
select amux.runtime_entry(:'a',:'ea',null) entry \gset
select pg_temp.start(:'ea','parallel') parallel \gset
insert into amux.app_cron_jobs(app_id,environment_id,name,schedule_expr,path)
 select :'a',id,'sample','* * * * *','/same' from amux.app_environments where app_id=:'a';
update amux.app_cron_jobs set enabled=true,next_run_at=now() where app_id=:'a';
insert into amux.app_secrets(app_id,app_environment_id,kind,encryption_version,ciphertext)
 values(:'a',:'ea','action_token',2,'original'),(:'a',:'et','storage_token',2,'manual');
update amux.app_secrets set revoked_at=now() where app_environment_id=:'et';
insert into amux.app_secrets(app_id,app_environment_id,kind,encryption_version,ciphertext)
 values(:'a',:'et','action_token',2,'test') returning id sid \gset
select pg_temp.start(:'et','off','undeploy') f \gset
select is(amux.runtime_entry(:'a',:'et',null),null,'entry stops at admission');
select ok(not enabled and next_run_at is null,'cron disabled immediately') from amux.app_cron_jobs where environment_id=:'et';
select ok(revoked_at is not null,'retired token cannot renew') from amux.app_secrets where id=:'sid';
select throws_ok(format('delete from amux.app_secrets where id=%L',:'sid'),'55000',null,'direct delete forbidden');
select has_function('amux','environment_uninstall',array['text','jsonb'],'checkpoint worker RPC');
select ok(not has_function_privilege('authenticated','amux.environment_uninstall(text,jsonb)','execute'),'worker is private');
select is(amux.environment_uninstall('list',jsonb_build_object('apps',array[:'a']))->0,:'f'::jsonb,'worker lists exact pilot');
select is(amux.environment_uninstall('list',jsonb_build_object('apps',array[:'b'])),'[]'::jsonb,'no other pilot');
select amux.environment_uninstall('claim',:'f') w \gset
select throws_ok(format('select amux.environment_uninstall(''finish'',%L)',:'w'::jsonb->'lease'),'55000',null,'missing checkpoints');
select (:'w'::jsonb->'lease')||'{"step":"httpTrigger"}' step \gset
select amux.environment_uninstall('start',:'step');
select amux.environment_uninstall('failed',:'step');
select is((amux.runtime_app(:'a',:'et')).fc_status,'uninstall_failed','not offline on failure');
select is(amux.environment_uninstall('claim',:'f'),null,'failed jobs yield a slot to other jobs');
update amux.app_environment_operations set lease_until=clock_timestamp()-interval '1 second' where id=(:'f'::jsonb->>'operationId')::uuid;
select amux.environment_uninstall('claim',:'f') retry \gset
select throws_ok(format('select amux.environment_uninstall(''start'',%L)',:'step'),'55000',null,'stale lease');
select (:'retry'::jsonb->'lease') lease \gset
create function pg_temp.complete(l jsonb) returns void language plpgsql as $$
declare step text; req jsonb;
begin
 foreach step in array array['httpTrigger','originDomain','aliases','versions','function'] loop
   req:=l||jsonb_build_object('step',step);
   perform amux.environment_uninstall('start',req);
   perform amux.environment_uninstall('complete',req);
 end loop;
 perform amux.environment_uninstall('finish',l);
end $$;
select pg_temp.complete(:'lease');
select is((amux.runtime_app(:'a',:'et')).fc_status,'uninstalled','offline only after all steps');
select ok(current_deployment_id is null and lifecycle='active' and session_version=1,'history retained, sessions invalidated') from amux.app_environments where id=:'et';
select is(amux.runtime_entry(:'a',:'ea',null),:'entry'::jsonb,'sibling entry intact');
select ok(enabled and next_run_at is not null,'sibling cron intact') from amux.app_cron_jobs where environment_id=:'ea';
select is((select ciphertext from amux.app_secrets where app_environment_id=:'ea' and kind='action_token'),'original','sibling secret intact');
select ok(pg_temp.op(:'ea','assert',:'parallel')='true','parallel fence unchanged');
select is((select count(*) from amux.app_secret_retirements where secret_id=:'sid' and retired_at is not null),1::bigint,'retirement audited');
select throws_ok(format('select amux.environment_uninstall(''finish'',%L)',:'lease'),'55000',null,'late finish');
select pg_temp.start(:'et','again') d \gset
select pg_temp.claim(:'et',:'d',:'n') d2 \gset
select pg_temp.op(:'et','claim',:'d2');
select throws_ok(format('select amux.environment_runtime_secret(%L,''storage_token'',null)',:'d'),'55000',null,'manual revocation preserved');
select throws_ok(format('select amux.environment_runtime_secret(%L,''action_token'',%L)',:'d',jsonb_build_object('id',:'sid','ciphertext','reuse')),'55000',null,'no old id reuse');
select isnt(amux.environment_runtime_secret(:'d','action_token',jsonb_build_object('id',gen_random_uuid(),'ciphertext','new'))->>'id',:'sid','fresh credential');
select pg_temp.op(:'et','finish',:'d2'::jsonb||jsonb_set(pg_temp.result(:'n'),'{functionBinding,id}','"new-id"'));
select ok(amux.runtime_entry(:'a',:'et',null) is not null,'new function live');
select ok(not enabled,'cron remains disabled') from amux.app_cron_jobs where environment_id=:'et';
-- Independent reinstall after a confirmed database pause.
savepoint database_reinstall;
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,external_id)
 values(:'et','role','123','cn-hangzhou','role:instance/app','instance/app');
select pg_temp.start(:'et','db-off','undeploy') off2 \gset
select amux.environment_uninstall('claim',:'off2')->'lease' db_lease \gset
select amux.environment_uninstall('start',:'db_lease'::jsonb||'{"step":"database"}');
select amux.environment_uninstall('complete',:'db_lease'::jsonb||'{"step":"database"}');
select pg_temp.complete(:'db_lease');
select pg_temp.start(:'et','db-live') dbf \gset
select pg_temp.claim(:'et',:'dbf',:'n') dbc \gset
select pg_temp.op(:'et','claim',:'dbc');
select throws_ok(format('select amux.environment_uninstall(''restore'',%L)',:'dbf'),'55000',null,'revoked secrets bar role activation');
rollback to database_reinstall;
-- Use a separate deployment with no revocations for the positive case.
select pg_temp.op(:'ea','cancel',:'parallel');
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,external_id)
 values(:'ea','role','123','cn-hangzhou','role:instance/initial','instance/initial');
select pg_temp.start(:'ea','main-off','undeploy') old_main \gset
select amux.environment_uninstall('claim',:'old_main')->'lease' ml \gset
select amux.environment_uninstall('start',:'ml'::jsonb||'{"step":"database"}');
select amux.environment_uninstall('complete',:'ml'::jsonb||'{"step":"database"}');
select pg_temp.complete(:'ml');
select pg_temp.start(:'ea','main-live') mr \gset
select pg_temp.claim(:'ea',:'mr','receipt-a') mc \gset
select pg_temp.op(:'ea','claim',:'mc');
select is(amux.environment_uninstall('restore',:'mr'),:'old_main'::jsonb->'operationId','restore matches exact successful stop');
select amux.environment_runtime_secret(:'mr','database_password',jsonb_build_object('id',gen_random_uuid(),'ciphertext','new'));
select pg_temp.op(:'ea','finish',:'mc'::jsonb||pg_temp.result('receipt-a'));
select is(amux.runtime_entry(:'a',:'ea',null),null,'confirmed function hidden while login is suspended');
select throws_ok(format('select pg_temp.start(%L,''race'',''undeploy'')',:'ea'),'55000',null,'no concurrent stop during activation');
select ok(not amux.drain_environment_operations(:'a',(:'mr'::jsonb->>'operationId')::uuid),'activation blocks purge');
select amux.drain_environment_operations(:'a',(:'mr'::jsonb->>'operationId')::uuid,true);
savepoint fairness;
-- Three deliberately stale activation jobs plus one valid activation. Even
-- failures before a credential can be read must yield queue space.
insert into amux.app_environments(app_id,name,branch) values(:'a','third','main'),(:'b','other','main');
with extra as (
  insert into amux.app_environment_deployments(environment_id,status,generation)
    select id,'running',1 from amux.app_environments where id not in (:'ea',:'et') returning id,environment_id
)
insert into amux.app_environment_operations(app_id,environment_id,generation,kind,actor_id,binding_revision,
  attempt_id,token,request_key,begin_hash,state,snapshot)
select e.app_id,e.id,1,'deploy',gen_random_uuid(),0,x.id,x.id::text,'stale','hash','deploying','{"activation":"old"}'
  from extra x join amux.app_environments e on e.id=x.environment_id;
select pg_temp.start(:'et','fifth','undeploy') fifth \gset
select jsonb_build_object('apps',array[:'a',:'b']) pilots \gset
select amux.environment_uninstall('list',:'pilots') batch \gset
select is((select count(*) from jsonb_array_elements(:'batch') f where f ? 'activation'),4::bigint,'activation batch filled');
select is(amux.environment_uninstall('list',:'pilots'),jsonb_build_array(:'fifth'::jsonb),'lost or failed batch does not starve fifth uninstall');
select ok(amux.environment_uninstall('claim',:'fifth') is not null,'fifth can proceed');
rollback to fairness;
select amux.environment_uninstall('list',jsonb_build_object('apps',array[:'a']))->0 act \gset
select is(:'act'::jsonb->>'activation','true','crash recovery queued');
select is(amux.environment_uninstall('activate',:'act')->>'restore',:'old_main'::jsonb->>'operationId','login requires confirmed receipt');
select amux.environment_uninstall('activated',:'act');
select ok(amux.runtime_entry(:'a',:'ea',null) is not null,'activated login enables entry');
select throws_ok(format('select amux.environment_uninstall(''activate'',%L)',:'act'),'55000',null,'no late activation');
select pg_temp.start(:'et','unknown','undeploy') u \gset
select amux.environment_uninstall('claim',:'u')->'lease'||'{"step":"httpTrigger"}'::jsonb next_req \gset
select amux.environment_uninstall('start',:'next_req');
select amux.environment_uninstall('unknown',:'next_req');
select is(amux.environment_uninstall('claim',:'u'),null,'unknown is not retried');
select is(amux.environment_uninstall('list',jsonb_build_object('apps',array[:'a'])),'[]'::jsonb,'unknown stays fenced');
select throws_ok(format('select pg_temp.start(%L,''conflict'')',:'et'),'55000',null,'unknown blocks redeploy');
select throws_ok(format('select pg_temp.op(%L,''finish'',%L)',:'et',:'d2'::jsonb||pg_temp.result(:'n')),'55000',null,'late deploy cannot revive entry');
select * from finish();
rollback;
