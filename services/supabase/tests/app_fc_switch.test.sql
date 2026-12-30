begin;
select no_plan();
\i fixtures/app_fc_switch.psql
savepoint drift;
select throws_ok(format('update amux.app_environments set desired_config_ref=''other'' where id=%L',:'et'),
 'PT409','fc_config_locked','claim pins the config before alias reservation');
-- Inject corrupt switch evidence independently to retain the read-side check.
update amux.app_environment_fc_switches set config_ref='other' where operation_id=(:'f3'::jsonb->>'operationId')::uuid;
select throws_ok(format('select pg_temp.sw(%L,''alias'',%L)',:'f3',:'done3'),'PT409',null,'draft config drift');
rollback to drift;
select is(pg_temp.sw(:'f3','alias',:'done3')->>'phase','alias','alias-only publication');
select pg_temp.op(:'ea','put','{"key":"SIBLING","is_secret":false,"value":"blue"}');
select updated_at stamp from amux.app_environment_variables where environment_id=:'ea' and key='SIBLING' \gset
select throws_ok(format('select amux.copy_environment_variable(%L,%L,%L,%L,''SIBLING'',%L)',:'u',:'a',:'ea',:'et',:'stamp'),
 'PT409','fc_config_locked','copy into a switching environment rolls back');
select ok(not exists(select from amux.app_environment_variables where environment_id=:'et' and key='SIBLING'),'no partial copy');
select is(pg_temp.sw(:'f3','verified',:'done3')->>'phase','verified','independent readback');
insert into amux.app_environment_variables(app_id,environment_id,key,is_secret,value,updated_by_user_id)
 values(:'a',:'et','EXISTING',false,'blue',:'u');
select throws_ok(format('select pg_temp.op(%L,''delete'',''{"key":"EXISTING"}'')',:'et'),
 'PT409','fc_config_locked','delete blocked after readback');
select is(pg_temp.sw(:'f3','finish',:'done3')->>'to','43','second version');
savepoint unlock;
select is(pg_temp.op(:'et','delete','{"key":"EXISTING"}'),'true'::jsonb,'delete resumes after finish');
rollback to unlock;
set local role service_role;
select amux.read_fc_deployment(:'u',:'a',:'et',(:'f2'::jsonb->>'attemptId')::uuid) selected \gset
select is(:'selected'::jsonb->'evidence',:'ev'::jsonb,'read retained deployment evidence');
select is(:'selected'::jsonb->>'servingDeploymentId',:'f3'::jsonb->>'attemptId','fresh serving id');
select is(:'selected'::jsonb->>'servingVersionId','43','fresh alias expectation');
select throws_ok(format('select amux.read_fc_deployment(%L,%L,%L,%L)',:'u',:'a',:'ea',:'f2'::jsonb->>'attemptId'),'PT404',null,'sibling inaccessible');
reset role;
select amux.begin_fc_operation(:'u',:'a',:'et',:'bound'::jsonb->'target','rollback','rb',:'f3'::jsonb->>'generation') rb \gset
select :'done'::jsonb||jsonb_build_object('from','43','entry',(:'done'::jsonb->'entry')||'{"mode":"stable"}',
 'targetDeploymentId',:'f2'::jsonb->>'attemptId','evidence',:'ev'::jsonb) back \gset
select throws_ok(format('select pg_temp.sw(%L,''alias'',%L)',:'rb',:'back'::jsonb-'evidence'),'PT409',null,'no evidence no rollback');
select is(pg_temp.sw(:'rb','alias',:'back')->>'phase','alias','select retained version');
select is(pg_temp.sw(:'rb','verified',:'back')->>'phase','verified','stable restored');
select is(pg_temp.sw(:'rb','finish',:'back')->>'servingDeploymentId',:'f2'::jsonb->>'attemptId','rollback receipt');
select is((select generation::text from amux.app_environments where id=:'et'),:'rb'::jsonb->>'generation','no generation rewind');
select is((select latest_attempt_id::text from amux.app_environments where id=:'et'),:'f3'::jsonb->>'attemptId','preserve latest attempt');
select is((select current_deployment_id::text from amux.app_environments where id=:'et'),:'f2'::jsonb->>'attemptId','serving pointer');
select is((select evidence->>'stableVersionId' from amux.app_environment_bindings where environment_id=:'et' and purpose='trigger'),'42','numeric serving read after rollback');
select * from finish();
rollback;
