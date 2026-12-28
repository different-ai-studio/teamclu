begin;
select no_plan();
select has_function('amux','environment_operation',array['uuid','uuid','uuid','text','jsonb'],'environment operation RPC');
-- B1 race fixture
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
select has_function('amux','environment_recycle',array['uuid','uuid','uuid','text','jsonb'],'private batch RPC');
create function pg_temp.recycle(e uuid, act text default 'delete', confirmation jsonb default '{}') returns jsonb language sql as $$
 select amux.environment_recycle('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',e,act,confirmation)
$$;
update amux.app_environment_runtime set projection=projection||'{"fc_status":"not_deployed","fc_endpoint":null,"fc_function_name":null}' where environment_id=:'ea';
update amux.apps set default_environment_id=:'et',default_work_environment_id=:'et' where id=:'a';
insert into amux.app_forge_repos(app_id,remote_url) values(:'a','https://fixture.invalid/repo.git');
insert into amux.app_secrets(app_id,app_environment_id,kind,encryption_version,ciphertext)
 select :'a',v,'action_token',2,'fixture' from unnest(array[:'ea'::uuid,:'et'::uuid]) v;
update amux.app_secrets set revoked_at=now() where app_id=:'a';
savepoint shared;
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,subpath,external_id)
 values(:'ea','storage','123','cn-hangzhou','oss:files','app-files/a/','files'),
       (:'et','storage','123','cn-hangzhou','oss:files','app-files/a/nested/','files');
select pg_temp.recycle(:'ea');
update amux.app_recycle_batches set deleted_at=now()-interval '720 hours',purge_after=now();
select throws_ok($q$select amux.environment_purge('claim','{"appId":"00000000-0000-0010-0000-000000000011"}')$q$,
 '55000',null,'overlapping storage refused');
rollback to shared;
select pg_temp.recycle(:'ea') receipt \gset
select ok(not amux.entry_session_active(:'ea','old',false),'inactive sessions blocked');
select has_function('amux','environment_purge',array['text','jsonb'],'private purge RPC');
select ok(not has_function_privilege('authenticated','amux.environment_purge(text,jsonb)','execute'),'service only');
create function pg_temp.claim() returns jsonb language sql as $$
 select amux.environment_purge('claim','{"appId":"00000000-0000-0010-0000-000000000011"}')
$$;
create function pg_temp.advance(j jsonb) returns void language plpgsql as $$
declare step text;
begin
 foreach step in array array['identity','database','objects','repository','verify'] loop
   if not (j->'steps' ? step) then
    perform amux.environment_purge('start',j||jsonb_build_object('step',step));
    perform amux.environment_purge('complete',j||jsonb_build_object('step',step));
   end if;
 end loop;
 perform amux.environment_purge('finish',j);
end $$;
create function pg_temp.age(age interval) returns void language sql as $$
 update amux.app_recycle_batches set deleted_at=now()-age,purge_after=now()-age+interval '720 hours'
 where state in ('recycled','purging')
$$;
savepoint early;
select pg_temp.recycle(:'ea','purge',:'receipt');
select is(pg_temp.claim(),null::jsonb,'early purge waits for outstanding STS');
rollback to early;
select pg_temp.age('29 days');
select is(pg_temp.claim(),null::jsonb,'day 29');
update amux.app_recycle_batches set deleted_at=now()-interval '720 hours',purge_after=now();
select pg_temp.claim() j \gset
select is(:'j'::jsonb->>'batchId',:'receipt'::jsonb->>'operationId','deadline claims exact batch');
select is(pg_temp.claim(),null::jsonb,'lease prevents duplicate');
select throws_ok(format('delete from amux.app_secrets where app_environment_id=%L',:'ea'),'55000',null,'lease alone cannot delete');
select throws_ok(format('delete from amux.app_secrets where app_environment_id=%L',:'et'),'55000',null,'no sibling delete');
select throws_ok(format('select amux.environment_purge(''finish'',%L)',:'j'),'55000',null,'steps required');
select amux.environment_purge('start',:'j'::jsonb||'{"step":"identity"}');
select amux.environment_purge('complete',:'j'::jsonb||'{"step":"identity"}');
select amux.environment_purge('start',:'j'::jsonb||'{"step":"database"}');
savepoint crash;
update amux.app_environment_purges set lease_until=now()-interval '10 seconds';
select pg_temp.claim() replay \gset
select ok(:'replay'::jsonb->>'owner'<>:'j'::jsonb->>'owner' and :'replay'::jsonb->>'operationId'=:'j'::jsonb->>'operationId','abandoned lease fenced, operation stable');
select amux.environment_purge('invalid',:'replay'::jsonb||'{"step":"manifest"}');
select is((select failed_step from amux.app_environment_purges),'manifest','invalid evidence requires reconciliation');
select is(pg_temp.claim(),null::jsonb,'invalid job does not starve other batches');
rollback to crash;
select amux.environment_purge('failed',:'j'::jsonb||'{"step":"database"}');
select throws_ok(format('insert into amux.app_environments(app_id,name) values(%L,''initial'')',:'a'),'23505',null,'failure reserves name');
select pg_temp.claim() resumed \gset
select ok(:'resumed'::jsonb->'steps' ? 'identity','progress durable');
select throws_ok(format('select pg_temp.advance(%L)',:'j'),'55000',null,'stale lease');
select pg_temp.advance(:'resumed');
select is((select count(*) from amux.app_secrets where app_id=:'a'),1::bigint,'only sibling remains');
select is((select count(*) from amux.app_forge_repos where app_id=:'a'),1::bigint,'single purge retains repository');
select throws_ok(format('insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator)
 values(%L,''schema'',''123'',''cn-hangzhou'',''schema:wrong'')',:'ea'),'55000',null,'no rebinding a tombstone');
select ok(fc_status='not_deployed' and fc_endpoint is null and fc_function_name is null and custom_domain is null,'initial projection cleared')
 from amux.apps where id=:'a';
select is(amux.initial_app_environment(:'a'),:'ea'::uuid,'immutable initial ID');
select ok(lifecycle='purged' and branch is null and name is null,'identity tombstone') from amux.app_environments where id=:'ea';
insert into amux.app_environments(app_id,name,branch) values(:'a','initial','main') returning id fresh,code fresh_code \gset
select ok(id<>:'fresh' and code<>:'fresh_code','never reuse identifiers') from amux.app_environments where id=:'ea';
select ok(not exists(select from amux.app_environment_runtime where environment_id=:'ea'),'no runtime resurrection');
select is(amux.runtime_entry(:'a',null,null),null::jsonb,'old host cannot resolve');
select ok(not amux.entry_session_active(:'ea','old',false),'old session denied');
savepoint hosted;
update amux.app_forge_repos set auth_kind='gitea_deploy_key' where app_id=:'a';
select pg_temp.recycle(null) hosted_job \gset
select amux.confirm_recycle_git_freeze(:'a',(:'hosted_job'::jsonb->>'operationId')::uuid);
select pg_temp.age('31 days');
select pg_temp.claim() repo_job \gset
select throws_ok(format('select pg_temp.advance(%L)',:'repo_job'),'55000',null,'hosted cleanup requires pinned repository');
select amux.environment_purge('start',:'repo_job'::jsonb||jsonb_build_object('step',v)),
       amux.environment_purge('complete',:'repo_job'::jsonb||jsonb_build_object('step',v)) from unnest(array['identity','database','objects']) v;
select amux.environment_purge('start',:'repo_job'::jsonb||'{"step":"repository"}');
select amux.environment_purge('pin',:'repo_job'::jsonb||'{"step":"repository","repoId":"41"}');
select throws_ok(format('select amux.environment_purge(''pin'',%L)',:'repo_job'::jsonb||'{"step":"repository","repoId":"42"}'),
 '55000',null,'repository identity immutable across retries');
rollback to hosted;
select pg_temp.recycle(null) whole \gset
select pg_temp.age('31 days');
update amux.app_recycle_batches set git_freeze_pending=true where state='recycled';
select is(pg_temp.claim(),null::jsonb,'pending Git freeze ignored');
update amux.app_recycle_batches set git_freeze_pending=false where state='recycled';
select pg_temp.claim() all_job \gset
select pg_temp.advance(:'all_job');
select ok(not exists(select from amux.apps where id=:'a'),'app removed');
select ok(not exists(select from amux.app_forge_repos where app_id=:'a'),'external repository detached');
select is((select count(*) from amux.app_recycle_batches where state='purged'),2::bigint,'audit retained');
select * from finish();
rollback;
