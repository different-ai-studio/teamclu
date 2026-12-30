begin;
select no_plan();
\set fc_readback_tests true
\i fixtures/app_fc_switch.psql
select is((select evidence from amux.app_environment_fc_switches where operation_id=(:'f3'::jsonb->>'operationId')::uuid),
 :'ev'::jsonb,'candidate stores only versioned metadata');
insert into amux.app_environment_variables(app_id,environment_id,key,is_secret,value,updated_by_user_id)
 values(:'a',:'et','COLOR',false,'red',:'u');
create function pg_temp.inspect_dispatch(f jsonb) returns jsonb language sql as $$
 select amux.fc_alias_dispatch('00000000-0000-0010-0000-000000000201',(f->>'appId')::uuid,
 (f->>'environmentId')::uuid,f,'read',repeat('b',64),null)
$$;
set local role service_role;
select is(pg_temp.sw(:'f3','alias',:'done3')->>'phase','alias','reserve switch');
select is(pg_temp.inspect_dispatch(:'f3')->'variables',
 '[{"key":"COLOR","is_secret":false,"value":"red","ciphertext":null}]'::jsonb,'only the fenced environment is returned');
select is(pg_temp.sw(:'f3','verified',:'done3')->>'phase','verified','confirm switch');
select is(pg_temp.inspect_dispatch(:'f3')#>>'{variables,0,value}','red','recovery gets fresh drafts');
select is(pg_temp.sw(:'f3','finish',:'done3')->>'to','43','commit with new evidence');
select ok(not (pg_temp.inspect_dispatch(:'f3') ? 'variables'),'terminal receipt omits drafts');
select * from finish();
rollback;
