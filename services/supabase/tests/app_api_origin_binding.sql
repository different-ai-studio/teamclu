begin;
select no_plan();
\i fixtures/app_api_origin_inventory.psql
select pg_temp.deploy_origin(:'b',:'eb');
set local role service_role;
select coalesce(amux.app_api_b1_serving(:'b',:'eb',:'env'),'{}') live \gset
select is(:'live'::jsonb->>'originGatewayEnvironmentId',:'env','trusted APIG placement before first grant');
select is(:'live'::jsonb#>'{material,originSecret}',:'tb'::jsonb,'deployment pins encrypted provider material');
select is(:'live'::jsonb->>'upstreamOrigin','https://prod.cn-hangzhou-vpc.fcapp.run','private Trigger endpoint');
select is(:'live'::jsonb#>'{material,apigTargets}',null::jsonb,'no fabricated grants');
select is(amux.app_api_b1_serving(:'b',:'eb',:'other'),null::jsonb,'wrong gateway rejected');
select is(amux.app_api_b1_serving(:'a',:'eb',:'env'),null::jsonb,'wrong app rejected');
reset role;
update amux.app_api_scoped_origins set trigger_id='different' where app_environment_id=:'eb';
select is(amux.app_api_b1_serving(:'b',:'eb',:'env'),null::jsonb,'conflicting Trigger evidence rejected');
select * from finish();
rollback;
