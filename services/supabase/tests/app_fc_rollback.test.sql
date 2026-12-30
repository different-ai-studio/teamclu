begin;
select no_plan();
\i fixtures/app_fc_switch.psql
select pg_temp.sw(:'f3','alias',:'done3');
select pg_temp.sw(:'f3','verified',:'done3');
select pg_temp.sw(:'f3','finish',:'done3');
select (:'f2'::jsonb->>'attemptId') old_id, (:'f3'::jsonb->>'attemptId') live_id, :'f3'::jsonb->>'generation' gen \gset
create function pg_temp.rb(p text,d uuid,req jsonb default null) returns jsonb language sql as $$
 select amux.fc_rollback('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',
 (select id from amux.app_environments where app_id='00000000-0000-0010-0000-000000000011' and name='test'),d,p,req)
$$;
select jsonb_build_object('requestId',gen_random_uuid(),'requestHash',repeat('b',64),'reason','restore',
 'expectedGeneration',:'gen','expectedServingId',:'live_id','previewDigest',repeat('e',64)) req \gset
select ok(not has_function_privilege('authenticated','amux.fc_rollback(uuid,uuid,uuid,uuid,text,jsonb)','execute'),'service-only');
select throws_ok(format('select pg_temp.rb(''read'',%L)',gen_random_uuid()),'PT404',null,'foreign deployment');
select is(pg_temp.rb('read',:'old_id')->>'generation',:'gen','read does not claim');
select is(amux.fc_rollback_status(:'u',:'a',:'et',array[:'old_id',:'live_id']::uuid[])->>:'old_id','available','retained item');
set local role service_role;
select is(amux.fc_rollback(:'u',:'a',:'et',:'old_id','read',null)#>>'{selected,versionId}','42','service reads candidate');
select ok(not has_table_privilege('service_role','amux.app_environment_variables','select'),'no API variable table grant');
reset role;
savepoint permissions;
select '00000000-0000-0010-0000-000000000202' delegate, '00000000-0000-0010-0000-000000000402' member \gset
insert into amux.app_member_access(app_id,member_id,permission_level) values (:'a',:'member','write');
select throws_ok(format('select amux.fc_rollback(%L,%L,%L,%L,''read'',null)',:'delegate',:'a',:'et',:'old_id'),
 'PT403',null,'write cannot preview');
select amux.set_app_environment_permission(:'u',:'a',:'et',:'member','admin',binding_revision)
 from amux.app_environments where id=:'et';
select is(amux.fc_rollback(:'delegate',:'a',:'et',:'old_id','read',null)->>'generation',:'gen','effective environment admin');
select amux.set_app_environment_permission(:'u',:'a',:'et',:'member','write',binding_revision)
 from amux.app_environments where id=:'et';
select throws_ok(format('select amux.fc_rollback(%L,%L,%L,%L,''begin'',%L)',:'delegate',:'a',:'et',:'old_id',:'req'),
 'PT403',null,'lost admin cannot execute');
rollback to permissions;
savepoint blocked;
update amux.app_environments set protected=true where id=:'et';
select is(pg_temp.rb('read',:'old_id')->>'blocked','protected_environment','protected');
select throws_ok(format('select pg_temp.rb(''begin'',%L,%L)',:'old_id',:'req'),'PT409',null,'no C2 bypass');
rollback to blocked;
savepoint drift;
update amux.app_environments set desired_config_ref='changed' where id=:'et';
select is(pg_temp.rb('read',:'old_id')->>'blocked','config_changed','detect draft edit');
rollback to drift;
savepoint removed;
update amux.app_environment_fc_versions set status='deleted',deleted_at=now() where deployment_id=:'old_id';
select is(pg_temp.rb('read',:'old_id')->>'blocked','version_unavailable','removed');
select is(amux.fc_rollback_status(:'u',:'a',:'et',array[:'old_id']::uuid[])->>:'old_id','version_unavailable','history unavailable');
rollback to removed;
select throws_ok(format('select pg_temp.rb(''begin'',%L,%L)',:'old_id',jsonb_set(:'req','{expectedGeneration}','"0"')),'PT409',null,'stale');
select pg_temp.rb('begin',:'old_id',:'req')->'fence' rb \gset
select throws_ok(format('select pg_temp.op(%L,''put'',''{"key":"COLOR","is_secret":false,"value":"red"}'')',:'et'),
 'PT409','fc_config_locked','pending rollback blocks edits before reservation');
select is(pg_temp.rb('read',:'old_id',:'req')->>'reserved','false','lost begin can be cancelled');
select is(pg_temp.rb('begin',:'old_id',:'req')->>'replay','true','concurrent duplicate cannot write');
select throws_ok(format('select pg_temp.rb(''read'',%L,%L)',:'old_id',jsonb_set(:'req','{reason}','"changed"')),'PT409',null,'changed reason');
select :'done'::jsonb||jsonb_build_object('from','43','entry',(:'done'::jsonb->'entry')||'{"mode":"stable"}',
 'targetDeploymentId',:'old_id','evidence',:'ev'::jsonb) back \gset
savepoint cancel_before_write;
select is(pg_temp.rb('cancel',:'old_id',:'req')->>'cancelled','true','safe pre-dispatch abort');
select is((select count(*) from amux.app_environment_operations where environment_id=:'et' and finished_at is null),
 0::bigint,'pre-dispatch abort releases fence');
select throws_ok(format('select pg_temp.sw(%L,''alias'',%L)',:'rb',:'back'),'55000',null,'late worker loses to cancel');
update amux.app_environments set generation=generation+1 where id=:'et';
select is(pg_temp.rb('read',:'old_id',:'req')->>'cancelled','true','cancel replay across generations');
rollback to cancel_before_write;
select pg_temp.sw(:'rb','alias',:'back');
select throws_ok(format('select pg_temp.rb(''cancel'',%L,%L)',:'old_id',:'req'),'PT409',null,'reserved remains locked');
select is(pg_temp.rb('read',:'old_id',:'req')->>'reserved','true','worker wins before cancel');
savepoint reject;
select repeat('d',64) marker, :'req'::jsonb||jsonb_build_object('markerDigest',repeat('d',64),'fence',:'rb'::jsonb) proof \gset
select amux.fc_alias_dispatch(:'u',:'a',:'et',:'rb','prepare',repeat('b',64),:'marker');
select format('select pg_temp.rb(''not_written'',%L,%L)',:'old_id',:'proof') fail_sql \gset
select throws_ok(:'fail_sql','PT409',null,'unknown does not unlock');
savepoint legacy_rejection;
select amux.fc_alias_dispatch(:'u',:'a',:'et',:'rb','rejected',repeat('b',64),:'marker');
select throws_ok(:'fail_sql','PT409',null,'legacy unclassified 4xx cannot unlock');
rollback to legacy_rejection;
select amux.fc_alias_dispatch(:'u',:'a',:'et',:'rb','refused',repeat('b',64),:'marker');
select throws_ok(format('select pg_temp.rb(''not_written'',%L,%L)',:'old_id',jsonb_set(:'proof','{markerDigest}',to_jsonb(repeat('c',64)))),
 'PT409',null,'wrong private marker');
select throws_ok(format('select pg_temp.rb(''not_written'',%L,%L)',:'old_id',jsonb_set(:'proof','{fence,generation}','"0"')),
 'PT409',null,'wrong fence');
select is(pg_temp.rb('not_written',:'old_id',:'proof')->>'failed','true','definite rejection ends operation');
select is((select current_deployment_id::text from amux.app_environments where id=:'et'),:'live_id','serving untouched');
select ok(not exists(select from amux.app_environment_operations where environment_id=:'et' and finished_at is null),'released');
update amux.app_environments set generation=generation+1 where id=:'et';
select is(pg_temp.rb('read',:'old_id',:'req')->>'failed','true','failure replay after newer generation');
select throws_ok(format('select pg_temp.rb(''read'',%L,%L)',:'old_id',jsonb_set(:'req','{reason}','"changed"')),'PT409',null,'failed receipt remains scoped');
rollback to reject;
select pg_temp.sw(:'rb','verified',:'back');
select pg_temp.sw(:'rb','finish',:'back') finished \gset
select is(pg_temp.rb('read',:'old_id',:'req')->'receipt',:'finished'::jsonb,'original receipt');
select is((select snapshot#>>'{rollback,reason}' from amux.app_environment_operations where id=(:'rb'::jsonb->>'operationId')::uuid),'restore','reason audited');
select is((select latest_attempt_id::text from amux.app_environments where id=:'et'),:'live_id','latest unchanged');
update amux.app_environments set generation=generation+1 where id=:'et';
select is(pg_temp.rb('read',:'old_id',:'req')->'receipt',:'finished'::jsonb,'historical receipt only');
select * from finish();
rollback;
