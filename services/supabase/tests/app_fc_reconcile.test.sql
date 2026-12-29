begin;
select no_plan();
\i fixtures/app_fc_switch.psql
create function pg_temp.recover(f jsonb,step text default 'read',h text default repeat('b',64)) returns jsonb language sql as $$
 select amux.fc_reconcile('00000000-0000-0010-0000-000000000201',(f->>'appId')::uuid,(f->>'environmentId')::uuid,f,step,h)
$$;
select ok(not has_function_privilege('authenticated','amux.fc_reconcile(uuid,uuid,uuid,jsonb,text,text)','execute'),'service-only recovery');
create function pg_temp.dispatch(f jsonb,step text,digest text default null) returns jsonb language sql as $$
 select amux.fc_alias_dispatch('00000000-0000-0010-0000-000000000201',(f->>'appId')::uuid,(f->>'environmentId')::uuid,f,step,repeat('b',64),digest)
$$;
select ok(not has_function_privilege('authenticated','amux.fc_alias_dispatch(uuid,uuid,uuid,jsonb,text,text,text)','execute'),'dispatch restricted');
set local role service_role;
select throws_ok(format('select pg_temp.dispatch(%L,''prepare'',%L)',:'f3',repeat('a',64)),'PT409',null,'no proof before intent');
select throws_ok(format('select pg_temp.recover(%L,''dispatched'')',:'f3'),'PT409',null,'no alias yet');
select is(pg_temp.sw(:'f3','alias',:'done3')->>'phase','alias','reserved');
select is(pg_temp.recover(:'f3')->>'dispatched','false','reservation alone not dispatched');
select throws_ok(format('select pg_temp.recover(%L,''read'',''other'')',:'f3'),'PT409',null,'request bound');
select throws_ok(format('select pg_temp.recover(%L)',:'f2'),'55000',null,'late generation');
select throws_ok(format('select pg_temp.dispatch(%L,''prepare'',''bad'')',:'f3'),'PT409',null,'bad digest');
select is(pg_temp.dispatch(:'f3','prepare',repeat('a',64))->>'markerDigest',repeat('a',64),'write ahead digest');
select throws_ok(format('select pg_temp.dispatch(%L,''prepare'',%L)',:'f3',repeat('b',64)),'PT409',null,'one marker');
select is(pg_temp.dispatch(:'f3','read')->>'markerDigest',repeat('a',64),'lost ACK still has digest');
select is(pg_temp.dispatch(:'f3','read')->>'dispatched','false','no inferred dispatch');
savepoint denied;
select throws_ok(format('select pg_temp.dispatch(%L,''rejected'',%L)',:'f3',repeat('b',64)),'PT409',null,'must match digest');
select is(pg_temp.dispatch(:'f3','rejected',repeat('a',64))->>'rejected','true','explicit rejection');
select is(pg_temp.dispatch(:'f3','read')->>'rejected','true','rejection is sticky');
rollback to denied;
select is(pg_temp.recover(:'f3','dispatched')->>'dispatched','true','record dispatch');
select throws_ok(format('select pg_temp.recover(%L,''dispatched'')',:'f3'),'PT409',null,'one acknowledgement');
select is(pg_temp.recover(:'f3')->>'versionOperationId',:'f3'::jsonb->>'operationId','publisher identity');
reset role;
savepoint revoked;
update amux.app_secrets set revoked_at=clock_timestamp() where id=:'sid';
select throws_ok(format('select pg_temp.recover(%L)',:'f3'),'PT409','fc_secret_changed','revoked secret blocks recovery');
rollback to revoked;
set local role service_role;
select is(pg_temp.sw(:'f3','verified',:'done3')->>'phase','verified','confirmed');
select is(pg_temp.recover(:'f3')->>'phase','verified','lost finish response');
select is(pg_temp.sw(:'f3','finish',:'done3')->>'to','43','repaired');
select is(pg_temp.recover(:'f3')->>'phase','succeeded','idempotent terminal read');
reset role;
select amux.begin_fc_operation(:'u',:'a',:'et',:'bound'::jsonb->'target','rollback','rb',:'f3'::jsonb->>'generation') rb \gset
select :'done'::jsonb||jsonb_build_object('from','43','entry',(:'done'::jsonb->'entry')||'{"mode":"stable"}',
 'targetDeploymentId',:'f2'::jsonb->>'attemptId','evidence',:'ev'::jsonb) back \gset
select is(pg_temp.sw(:'rb','alias',:'back')->>'phase','alias','rollback reserved');
select is(pg_temp.recover(:'rb','dispatched')->>'versionOperationId',:'f2'::jsonb->>'operationId','original publisher, not rollback');
select is(pg_temp.recover(:'rb')->>'operationId',:'rb'::jsonb->>'operationId','rollback owns alias');
select * from finish();
rollback;
