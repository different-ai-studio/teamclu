begin;
select no_plan();
-- A1 before sticky initialization
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_1b.sql
update amux.apps set env_deployed_at=now()-interval '1 hour' where id=:'a';
insert into amux.app_environments(app_id,name,branch) values(:'a','initial','main') returning id ea \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','initial','main') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select pg_temp.cutover(true,pg_temp.secret_check_id());
select amux.begin_app_lifecycle(:'a','undeploy')->>'id' as legacy \gset
select amux.claim_app_undeploy(:'legacy')->>'lease_owner' as legacy_owner \gset
select amux.finish_app_undeploy(:'legacy',:'legacy_owner','{"httpTrigger":{},"function":{},"artifact":{},"oauthClient":{},"originDomain":{}}');
select ok(fc_status='uninstalled' and env_deployed_at is not null,'real A1 uninstall retains deployment clock') from amux.apps where id=:'a';
insert into amux.app_env_vars(app_id,key,value) values(:'a','COLOR','blue');
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset

create function pg_temp.op(e uuid,action text,body jsonb default '{}') returns jsonb language sql as $$
 select amux.environment_operation('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',e,action,body)
$$;
create function pg_temp.start(e uuid,k text,kind text default 'deploy') returns jsonb language sql as $$
 select pg_temp.op(e,'begin',jsonb_build_object('kind',kind,'expectedRevision',pg_temp.op(e,'read')->>'revision',
  'idempotencyKey',k,'token',k||e::text,'attemptId',gen_random_uuid(),'revision','abc'))
$$;
select code n,replace(id::text,'-','') suffix from amux.app_environments where id=:'et' \gset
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
select pg_temp.claim(:'et',pg_temp.start(:'et','test'),:'n') c \gset
select pg_temp.op(:'et','claim',:'c');
select pg_temp.op(:'et','finish',:'c'::jsonb||pg_temp.result(:'n'));

update amux.apps set default_environment_id=:'et',default_work_environment_id=:'et' where id=:'a';
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'a','00000000-0000-0010-0000-000000000402','admin');
select lives_ok(format('select amux.environment_recycle(%L,%L,%L,''delete'',''{}'')',:'admin',:'a',:'ea'),'historical A1 timestamp does not block recycle');
select is((select lifecycle from amux.app_environments where id=:'ea'),'recycled','initial in recycle bin');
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
savepoint siblings;
select lives_ok(format('insert into amux.app_cron_jobs(app_id,environment_id,name,schedule_expr,path)
 values(%L,%L,''sample'',''* * * * *'',''/same'')',:'a',:'et'),'sibling Cron insert');
select lives_ok(format('insert into amux.app_secrets(app_id,app_environment_id,kind,encryption_version,ciphertext)
 values(%L,%L,''action_token'',2,''fresh'')',:'a',:'et'),'sibling token');
select lives_ok(format('delete from amux.app_member_access where app_id=%L',:'a'),'sibling revoke');
select throws_ok(format('insert into amux.app_cron_jobs(app_id,environment_id,name,schedule_expr,path)
 values(%L,%L,''sample'',''* * * * *'',''/bad'')',:'a',:'ea'),'55000',null,'recycled Cron refused');
select pg_temp.start(:'et','before-purge','undeploy') before_purge \gset
select pg_temp.complete(amux.environment_uninstall('claim',:'before_purge')->'lease');
select is((amux.runtime_app(:'a',:'et')).fc_status,'uninstalled','sibling uninstall with initial recycled');
rollback to siblings;
update amux.app_environments set lifecycle='purged' where id=:'ea';
delete from amux.app_member_access where app_id=:'a';
select is(amux.effective_environment_role('00000000-0000-0010-0000-000000000402',:'a',:'et'),'none','revoke survives tombstone');
insert into amux.app_cron_jobs(app_id,environment_id,name,schedule_expr,path) values(:'a',:'et','sample','* * * * *','/same');
update amux.app_cron_jobs set enabled=true,next_run_at=now() where environment_id=:'et';
insert into amux.app_secrets(app_id,app_environment_id,kind,encryption_version,ciphertext)
 values(:'a',:'et','action_token',2,'fresh');
select pg_temp.start(:'et','off','undeploy') f \gset
select amux.environment_uninstall('claim',:'f')->'lease' lease \gset
select pg_temp.complete(:'lease');
select is((amux.runtime_app(:'a',:'et')).fc_status,'uninstalled','offline only after all steps');
select ok(current_deployment_id is null and lifecycle='active' and session_version=1,'history retained, sessions invalidated') from amux.app_environments where id=:'et';

select ok(not enabled and next_run_at is null,'sibling Cron suspended') from amux.app_cron_jobs where environment_id=:'et';
select is((select count(*) from amux.app_secrets where app_environment_id=:'et'),0::bigint,'sibling runtime token retired');
select * from finish();
rollback;
