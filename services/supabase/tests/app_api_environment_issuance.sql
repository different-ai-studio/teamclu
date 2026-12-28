begin;
select no_plan();
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_1b.sql
insert into amux.app_environments(app_id,name,branch) select id,'main','main' from amux.apps;
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select pg_temp.cutover(true,pg_temp.secret_check_id());
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et,generation g \gset
insert into amux.app_api_gateway_candidates values(:'a',:'et',:'env');
select gen_random_uuid() req, gen_random_uuid() sid \gset
set local role service_role;
select amux.app_api_issue_environment_caller(:'env',:'a',:'et',:'g',:'req',:'sid','first') rid \gset
select is(amux.app_api_issue_environment_caller(:'env',:'a',:'et',:'g',:'req',gen_random_uuid(),'retry'),:'rid'::uuid,'retry returns stable reservation');
select is(amux.app_api_issue_environment_caller(:'env',:'a',:'et',:'g',gen_random_uuid(),gen_random_uuid(),'new'),:'rid'::uuid,'ordinary redeploy cannot rotate');
reset role;
select is((select ciphertext from amux.app_secrets where id=:'sid'),'first','original retained');
select is((select count(*) from amux.app_secrets where app_environment_id=:'et'),1::bigint,'one slot');
select ok(not has_function_privilege('authenticated','amux.app_api_issue_environment_caller(uuid,uuid,uuid,bigint,uuid,uuid,text)','execute'),'no direct issuance');
select format('select amux.app_api_issue_environment_caller(%L,%L,%L,%s,%L,gen_random_uuid(),''again'')',:'env',:'a',:'et',:'g',:'req') retry \gset
update amux.app_secrets set revoked_at=now() where id=:'sid';
select throws_ok(:'retry','PT409',null,'revocation cannot be retried');
update amux.app_environments set generation=generation+1 where id=:'et';
select throws_ok(:'retry','PT409','stale_api_issuance','stale generation');
select * from finish();
rollback;
