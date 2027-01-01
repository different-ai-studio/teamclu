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
savepoint unpublished_default;
select pg_temp.recycle(:'ea','restore');
update amux.apps set default_environment_id=:'ea',default_work_environment_id=:'ea' where id=:'a';
update amux.app_environment_runtime set projection=projection||'{"fc_status":null}' where environment_id=:'ea';
update amux.app_environment_runtime set projection=projection||jsonb_build_object('fc_status','uninstalled','undeploy_operation',
  jsonb_build_object('id',gen_random_uuid(),'status','succeeded')) where environment_id=:'et';
select pg_temp.recycle(:'et') test_receipt \gset
select pg_temp.recycle(null) unpublished_receipt \gset
select pg_temp.age('31 days');
select pg_temp.claim() first_job \gset
select is(:'first_job'::jsonb->>'batchId',:'test_receipt'::jsonb->>'operationId','earlier Test batch purges first');
select throws_ok(format('update amux.app_environments set name=null,branch=null,lifecycle=''purged'',recycle_batch_id=null where id=%L',:'et'),
 'PT409','environment_busy','a worker lease cannot clear the branch under a whole-app drain');
select pg_temp.advance(:'first_job');

savepoint drift;
update amux.app_environment_runtime set projection=projection-'fc_status' where environment_id=:'ea';
select is(pg_temp.claim()#>'{targets,0,status}','null'::jsonb,'missing status cannot produce a worker-safe manifest');
rollback to drift;
update amux.app_environment_runtime set projection=projection||'{"fc_function_name":"leftover"}' where environment_id=:'ea';
select is(pg_temp.claim()#>'{targets,0,status}','null'::jsonb,'FC residue cannot produce a worker-safe manifest');
rollback to drift;

select pg_temp.claim() unpublished_job \gset
select is(:'unpublished_job'::jsonb->>'batchId',:'unpublished_receipt'::jsonb->>'operationId','whole batch follows Test');
select is(:'unpublished_job'::jsonb#>>'{targets,0,status}','not_deployed','manifest translates verified explicit null for the worker');
select is((select prior->:'ea' from amux.app_recycle_batches where id=(:'unpublished_job'::jsonb->>'batchId')::uuid),
  'null'::jsonb,'manifest translation preserves the original batch receipt');
select pg_temp.advance(:'unpublished_job');
select ok(not exists(select from amux.apps where id=:'a'),'unpublished default permits finishing whole purge');
rollback to unpublished_default;

savepoint early;
select pg_temp.recycle(:'ea','purge',:'receipt');
select is(pg_temp.claim(),null::jsonb,'early purge waits for outstanding STS');
rollback to early;
select pg_temp.age('29 days');
select is(amux.environment_maintenance('purge',null),'[]'::jsonb,'no early discovery');
select is(pg_temp.claim(),null::jsonb,'day 29');
update amux.app_recycle_batches set deleted_at=now()-interval '720 hours',purge_after=now();
select is(amux.environment_maintenance('purge',null),jsonb_build_array(:'a'::text),'only due purge');
select is(amux.environment_maintenance('purge',:'a'),'[]'::jsonb,'purge app cursor');
select pg_temp.claim() j \gset
select is(amux.environment_maintenance('purge',null),'[]'::jsonb,'active lease hidden');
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
select is(pg_temp.claim(),null::jsonb,'failed job in persistent backoff');
update amux.app_environment_purges set lease_until=now()-interval '1 second';
savepoint scheduler;
insert into amux.app_recycle_batches(app_id,deleted_by,deleted_at,purge_after,state,prior)
  values(:'b',gen_random_uuid(),now()-interval '720 hours',now(),'recycled','{}');
select is(amux.environment_purge('list',jsonb_build_object('apps',jsonb_build_array(:'a'::text,:'b'::text))),
 jsonb_build_array(:'b'::text,:'a'::text),'unattempted app precedes previously failing app');
rollback to scheduler;
select pg_temp.claim() resumed \gset
select ok(:'resumed'::jsonb->'steps' ? 'identity','progress durable');
select throws_ok(format('select pg_temp.advance(%L)',:'j'),'55000',null,'stale lease');
savepoint checkpoint;
select amux.environment_purge('start',:'resumed'::jsonb||'{"step":"database"}');
select amux.environment_purge('complete',:'resumed'::jsonb||'{"step":"database"}');
select amux.environment_purge('start',:'resumed'::jsonb||'{"step":"objects"}');
select amux.environment_purge('page',:'resumed'::jsonb||'{"step":"objects"}');
select ok(pages=1 and owner is null and not steps ? 'objects','page progress releases lease without completing prefix')
 from amux.app_environment_purges;
select pg_temp.claim() paged \gset
select amux.environment_purge('start',:'paged'::jsonb||jsonb_build_object('step',v)),
       amux.environment_purge('complete',:'paged'::jsonb||jsonb_build_object('step',v)) from unnest(array['objects','repository','verify']) v;
select amux.environment_purge('failed',:'paged'::jsonb||'{"step":"finish"}');
select ok(failed_step='finish' and owner is null and lease_until>now(),'final transaction retry tracked separately') from amux.app_environment_purges;
rollback to checkpoint;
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
select ok(amux.confirm_recycle_git_freeze(:'a',(:'hosted_job'::jsonb->>'operationId')::uuid,'https://fixture.invalid','41',false),'reserve frozen repository');
select ok(amux.confirm_recycle_git_freeze(:'a',(:'hosted_job'::jsonb->>'operationId')::uuid,'https://fixture.invalid','41',true),'confirm frozen repository');
select ok(not amux.confirm_recycle_git_freeze(:'a',(:'hosted_job'::jsonb->>'operationId')::uuid,'https://fixture.invalid','42',false),'cannot overwrite original freeze ID');
select pg_temp.age('31 days');
select pg_temp.claim() repo_job \gset
select is(:'repo_job'::jsonb#>>'{repository,id}','41','first claim uses frozen ID');
select is(:'repo_job'::jsonb#>>'{repository,provider}','https://fixture.invalid','provider fixed before claim');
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
