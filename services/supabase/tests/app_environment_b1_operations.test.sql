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
select ok(not has_function_privilege('authenticated','amux.environment_operation(uuid,uuid,uuid,text,jsonb)','execute'),'private');
select is(pg_temp.op(:'ea','list')->'items'->0->>'value','blue','initial only');
select throws_ok(format('update amux.app_env_vars set value=''stale'' where app_id=%L',:'a'),'PT409',null,'retired variable writer cannot race');
select throws_ok(format('select amux.begin_app_lifecycle(%L,''undeploy'')',:'a'),'55000','lifecycle_conflict','retired worker cannot uninstall');
select pg_temp.op(:'et','put','{"key":"SECRET","is_secret":true,"ciphertext":"sealed"}');
select ok(not (pg_temp.op(:'et','list')::text like '%sealed%'),'masked list');
select pg_temp.op(:'et','delete','{"key":"SECRET"}');
select is(pg_temp.op(:'et','list')->'items','[]'::jsonb,'empty second');
select pg_temp.op(:'et','put','{"key":"COLOR","value":"red","is_secret":false}');
select is(pg_temp.op(:'ea','list')->'items'->0->>'value','blue','same key isolated');
select is(pg_temp.op(:'et','read')->'projection'->>'fc_endpoint',null,'no inherited projection');
savepoint protected;
update amux.app_environments set protected=true where id=:'ea';
select lives_ok(format('select pg_temp.op(%L,''put'',%L)',:'ea','{"key":"COLOR","value":"draft","is_secret":false}'),'protected draft variables permitted');
select throws_ok(format('select pg_temp.start(%L,''direct'')',:'ea'),'PT409',null,'protected release requires approval');
rollback to protected;
savepoint lost;
select jsonb_build_object('kind','deploy','expectedRevision',pg_temp.op(:'ea','read')->>'revision','idempotencyKey','lost',
 'token','first','attemptId',gen_random_uuid(),'revision','abc','gitCommitSha',repeat('a',40)) original \gset
select pg_temp.op(:'ea','begin',:'original') owner \gset
select lives_ok(format('select pg_temp.op(%L,''begin'',%L)',:'ea',:'original'),'lost begin response retries with original revision');
select is((select count(*) from amux.app_environment_operations where environment_id=:'ea'),1::bigint,'one owner');
select throws_ok(format('select pg_temp.op(%L,''begin'',%L)',:'ea',:'original'::jsonb||jsonb_build_object('expectedRevision',pg_temp.op(:'ea','read')->>'revision','gitCommitSha',repeat('b',40))),
 'PT409',null,'different input with same key');
select throws_ok(format('select pg_temp.op(%L,''upload'',%L)',:'ea',:'owner'::jsonb||jsonb_build_object('gitCommitSha',repeat('b',40))),
 '55000','stale_environment_operation','branch head cannot be substituted after admission');
select throws_ok(format('select pg_temp.op(%L,''begin'',%L)',:'ea',:'original'::jsonb||'{"idempotencyKey":"fresh"}'),
 'PT409',null,'new operation must pass revision gate');
update amux.app_environments set frozen=true where id=:'ea';
update amux.app_environments set frozen=false where id=:'ea';
select throws_ok(format('select pg_temp.op(%L,''begin'',%L)',:'ea',:'original'),'55000','stale_environment_operation','retry must still own a current fence');
rollback to lost;
select pg_temp.start(:'ea','same') f1 \gset
select pg_temp.start(:'et','same') f2 \gset
select isnt(:'f1'::jsonb->>'attemptId',:'f2'::jsonb->>'attemptId','same key independent attempts');
select throws_ok(format('select pg_temp.start(%L,''other'',''undeploy'')',:'ea'),'55000','lifecycle_conflict','deploy blocks undeploy');
select throws_ok(format('update amux.app_environments set branch=''other'' where id=%L',:'ea'),'PT409',null,'branch blocked');
select throws_ok(format('insert into amux.app_lifecycle_operations(app_id,kind) values(%L,''delete'')',:'a'),'55000','lifecycle_conflict','old deletion blocked');
select throws_ok(format('select pg_temp.op(%L,''assert'',%L)',:'et',:'f1'),'55000','stale_environment_operation','wrong target');
select throws_ok(format('select pg_temp.op(%L,''assert'',%L)',:'ea',:'f1'::jsonb||'{"generation":"999"}'),'55000','stale_environment_operation','wrong generation');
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
select pg_temp.claim(:'ea',:'f1','receipt-a') c1,pg_temp.claim(:'et',:'f2','receipt-test') c2 \gset
select pg_temp.op(:'ea','claim',:'c1');
select pg_temp.op(:'et','claim',:'c2') cfg \gset
select pg_temp.op(:'et','put','{"key":"COLOR","value":"green","is_secret":false}');
select is(:'cfg'::jsonb->'variables'->0->>'value','red','claim freezes variable snapshot');
select throws_ok(format('select pg_temp.op(%L,''finish'',%L)',:'ea',:'c1'::jsonb||pg_temp.result('receipt-a')||jsonb_build_object('requestHash',repeat('b',64))),'55000','stale_environment_operation','hash mismatch');
select throws_ok(format('select pg_temp.op(%L,''finish'',%L)',:'ea',:'c1'::jsonb||pg_temp.result('receipt-a')||jsonb_build_object('attemptId',gen_random_uuid())),'55000','stale_environment_operation','wrong attempt');
select pg_temp.op(:'ea','finish',:'c1'::jsonb||pg_temp.result('receipt-a')) live \gset
select is(pg_temp.op(:'ea','finish',:'c1'::jsonb||pg_temp.result('receipt-a')),:'live'::jsonb,'replay');
select pg_temp.op(:'et','finish',:'c2'::jsonb||pg_temp.result('receipt-test'));
select is((select count(*) from amux.app_environments where current_deployment_id=latest_attempt_id and app_id=:'a'),2::bigint,'both published');
select ok((select d.config_ref<>e.desired_config_ref from amux.app_environments e join amux.app_environment_deployments d
 on d.id=e.current_deployment_id where e.id=:'et'),'post-claim edit stays pending');
savepoint revoked;
select pg_temp.start(:'et','revoked') fr \gset
update amux.app_environments set frozen=true where id=:'et';
update amux.app_environments set frozen=false where id=:'et';
select throws_ok(format('select pg_temp.op(%L,''upload'',%L)',:'et',:'fr'),'55000','stale_environment_operation','thaw cannot revive stale operation');
rollback to revoked;
select pg_temp.start(:'ea','retry') f3 \gset
select pg_temp.claim(:'ea',:'f3','receipt-a') c3 \gset
select pg_temp.op(:'ea','claim',:'c3');
select throws_ok(format('select pg_temp.op(%L,''cancel'',%L)',:'ea',:'f3'),'55000',null,'unknown outcome remains locked');
select throws_ok(format('select pg_temp.op(%L,''finish'',%L)',:'ea',:'c1'::jsonb||pg_temp.result('receipt-a')),'55000','stale_environment_operation','late callback');
select pg_temp.op(:'ea','finish',:'c3'::jsonb||'{"status":"failed"}');
select ok((select current_deployment_id=(:'f1'::jsonb->>'attemptId')::uuid and latest_attempt_id=(:'f3'::jsonb->>'attemptId')::uuid from amux.app_environments where id=:'ea'),'rejected deployment preserves serving version');
select pg_temp.start(:'ea','last') f4 \gset
select is(pg_temp.op(:'ea','cancel',:'f4'),'true'::jsonb,'successful cancellation returns true to FC');
select is((select count(*) from amux.app_environment_operations where finished_at is null),0::bigint,'released only known failures');
select pg_temp.start(:'ea','abandoned') abandoned \gset
update amux.app_environment_operations set lease_until=clock_timestamp()-interval '1 second' where finished_at is null;
select ok(amux.drain_environment_operations(:'a',gen_random_uuid()),'retire abandoned reservation on drain');
select is((select status from amux.app_environment_deployments where id=(:'abandoned'::jsonb->>'attemptId')::uuid),
  'cancelled','abandoned attempt retained');
select * from finish();
rollback;
