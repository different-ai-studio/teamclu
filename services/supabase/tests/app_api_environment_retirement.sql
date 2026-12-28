begin;
select no_plan();
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_catalog.sql
\set actor '00000000-0000-0010-0000-000000000401'
\set path '/internal/api/v1/items'
select pg_temp.catalog('draft',pg_temp.draft(0,'edge')) draft \gset
select pg_temp.catalog('publish',pg_temp.publish(:'draft'));
select id api_op from amux.app_api_operations where app_id=:'b' and path=:'path' \gset
insert into amux.app_environments(app_id,name,branch) values(:'a','initial','main') returning id ea \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','initial','main') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select pg_temp.cutover(true,pg_temp.secret_check_id());
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset
insert into amux.app_api_environments(name) values ('secondary') returning id gw2 \gset
insert into amux.app_api_gateway_candidates values (:'a',:'ea',:'env'),(:'a',:'et',:'env'),(:'a',:'et',:'gw2');
select generation old_gen,gen_random_uuid() issue_req,gen_random_uuid() sid from amux.app_environments where id=:'et' \gset
set local role service_role;
select amux.app_api_issue_environment_caller(:'env',:'a',:'et',:'old_gen',:'issue_req',:'sid','sealed-test') caller \gset
reset role;
select amux.app_api_stage_environment_identity(:'gw2',:'a',:'et','provider',null,'test',repeat('y',43)) provider \gset
select amux.app_api_stage_environment_identity(:'env',:'a',:'ea','provider',null,'initial',repeat('x',43)) sibling \gset
insert into amux.app_secrets(app_id,app_environment_id,kind,ciphertext,encryption_version)
 values(:'a',:'ea',format('app_api_caller:%s:%s:v1',:'env',:'a'),'sealed-initial',2) returning id initial_sid \gset
select amux.app_api_stage_environment_identity(:'env',:'a',:'ea','caller',:'initial_sid',null,null) initial_caller \gset
insert into amux.app_environment_deployments(environment_id,status,verified_at)
 values(:'et','succeeded',now()) returning id dep \gset
update amux.app_environments set current_deployment_id=:'dep' where id=:'et';
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,external_id)
 values(:'et','function','123','cn-hangzhou','function:fixture','fixture'),
       (:'et','trigger','123','cn-hangzhou','trigger:fixture','http-fixture');

-- Establish a confirmed grant before uninstalling its Caller.
insert into amux.app_api_gateway_candidates values(:'b',:'eb',:'env');
insert into amux.app_api_environment_operations(app_id,app_environment_id,gateway_environment_id,operation_id)
 values(:'b',:'eb',:'env',:'api_op');
select amux.app_api_stage_environment_identity(:'env',:'b',:'eb','provider',null,'target',repeat('t',43));
insert into amux.app_environment_deployments(environment_id,status,verified_at)
 values(:'eb','succeeded',now()) returning id target_dep \gset
update amux.app_environments set current_deployment_id=:'target_dep' where id=:'eb';
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'et',:'b',:'eb',:'api_op','GET',:'path') scope \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'et',:'b',:'eb',:'api_op','GET',:'path',:'scope',gen_random_uuid()) edge,
 gen_random_uuid() edge_req \gset
select amux.app_api_begin_environment_edge(:'actor',:'edge',:'edge_req') ctx \gset
select ok(amux.app_api_confirm_environment_edge(:'edge_req',side,:'ctx'),'original grant confirms '||side)
 from unnest(array['caller','provider','gateway']) side;
select ok(amux.app_api_environment_edge_ready(:'edge'),'original grant ready');

select jsonb_build_object('kind','undeploy','idempotencyKey','off',
 'expectedRevision',amux.environment_operation(:'admin',:'a',:'et','read','{}')->>'revision') request \gset
select lives_ok(format($q$select amux.environment_operation(%L,%L,%L,'begin',%L)$q$,:'admin',:'a',:'et',:'request'),
 'normal undeploy initiates scoped withdrawal with live Caller');
select amux.environment_operation(:'admin',:'a',:'et','begin',:'request') f \gset
select :'f'::jsonb->>'operationId' op \gset
select ok(not amux.app_api_environment_edge_ready(:'edge'),'admission immediately closes previous proofs');
select is((select revoked_at is not null from amux.app_secrets where id=:'sid'),true,'Caller revoked at admission');
select is((amux.app_api_environment_identity(:'gw2',:'a',:'et','provider')).reservation_id,null,'pending removal blocks proof');
select throws_ok(format($q$select amux.app_api_stage_environment_identity(%L,%L,%L,'provider',null,'test',repeat('y',43))$q$,:'gw2',:'a',:'et'),
 '23514','identity_scope_mismatch','cannot register during uninstall');
select ok(not has_function_privilege('authenticated',rpc,'execute') and not has_function_privilege('anon',rpc,'execute')
 and has_function_privilege('service_role',rpc,'execute'),'worker-only RPC '||rpc)
from unnest(array['amux.app_api_withdrawal_challenges(uuid)','amux.app_api_confirm_withdrawal(jsonb)',
 'amux.app_api_issue_environment_caller(uuid,uuid,uuid,bigint,uuid,uuid,text)']) rpc;
select ok(not has_table_privilege(client,ledger,'select,insert,update,delete,truncate'),client||' cannot access '||ledger)
 from unnest(array['anon','authenticated','service_role']) client
 cross join unnest(array['amux.app_api_identity_retirements','amux.app_api_issuance_requests']) ledger;

set local role service_role;
select amux.app_api_withdrawal_challenges(:'op') proofs \gset
select is(jsonb_array_length(:'proofs'),2,'each scoped identity requires a separate ACK');
select value c from jsonb_array_elements(:'proofs') where value->>'reservationId'=:'caller' \gset
select value p from jsonb_array_elements(:'proofs') where value->>'reservationId'=:'provider' \gset
select ok(:'c'::jsonb @> jsonb_build_object('operationId',:'op','gatewayEnvironmentId',:'env',
 'generation',:'f'::jsonb->'generation','secretId',:'sid') and :'p'::jsonb->>'gatewayEnvironmentId'=:'gw2',
 'withdrawal identifies both gateways and the exact secret');
select ok(:'proofs' not like '%sealed-test%', 'no secret in withdrawal');
select is(amux.app_api_confirm_withdrawal(:'c'::jsonb-field),false,'reject missing '||field)
from unnest(array['operationId','requestId','reservationId','gatewayEnvironmentId','secretId','generation','bindingRevision']) field;
select is(amux.app_api_confirm_withdrawal(:'c'::jsonb||jsonb_build_object(field,replacement)),false,'reject mismatched '||field)
from (values ('appId',:'b'),('appEnvironmentId',:'ea'),('operationId',gen_random_uuid()::text),('requestId',gen_random_uuid()::text),('gatewayEnvironmentId',:'gw2'),
 ('reservationId',:'provider'),('secretId',gen_random_uuid()::text),('generation','999'),('bindingRevision','999')) t(field,replacement);
select throws_ok(format($q$select amux.environment_uninstall('claim',%L)$q$,:'f'),
 '55000','api_withdrawal_required','wrong ACKs cannot start cleanup');
select is(amux.app_api_confirm_withdrawal(:'c'),true,'Caller acknowledged');
select is(amux.app_api_confirm_withdrawal(:'c'),true,'duplicate ACK is idempotent');
select throws_ok(format($q$select amux.environment_uninstall('claim',%L)$q$,:'f'),
 '55000','api_withdrawal_required','duplicate ACK cannot stand in for second gateway');
reset role;
select is((select count(*) from amux.app_api_environment_identities where app_environment_id=:'et'),2::bigint,'partial ACK keeps references');
select is((select ciphertext from amux.app_secrets where id=:'sid'),'sealed-test','partial ACK retains exact secret');
savepoint changed_binding;
update amux.app_environments set binding_revision=binding_revision+1 where id=:'et';
select is(amux.app_api_withdrawal_challenges(:'op'),'[]'::jsonb,'changed binding fences challenges');
select is(amux.app_api_confirm_withdrawal(:'p'),false,'current proof becomes stale after binding change');
rollback to changed_binding;
select is(amux.environment_uninstall('list',jsonb_build_object('apps',jsonb_build_array(:'a'))),'[]'::jsonb,
 'partial ACK cannot occupy a B1 cleanup queue slot');
select is(amux.app_api_confirm_withdrawal(:'p'),true,'Provider acknowledged');
select throws_ok(format('delete from amux.app_api_environment_identities where reservation_id=%L',:'provider'),
 '23514','immutable_identity','complete ACKs alone do not release identities');
select is(amux.environment_uninstall('list',jsonb_build_object('apps',jsonb_build_array(:'a'))),jsonb_build_array(:'f'::jsonb),
 'last ACK hands operation back to B1');
select amux.environment_uninstall('claim',:'f')->'lease' lease \gset
select throws_ok(format($q$select amux.environment_uninstall('finish',%L)$q$,:'lease'),'55000',null,'ACK cannot skip cleanup');
savepoint before_unknown;
select :'lease'::jsonb||'{"step":"httpTrigger"}' step \gset
select amux.environment_uninstall('start',:'step');
select amux.environment_uninstall('unknown',:'step');
select is(amux.environment_uninstall('claim',:'f'),null,'unknown external outcome prevents retry');
select is((select count(*) from amux.app_api_environment_identities where app_environment_id=:'et'),2::bigint,'unknown outcome retains reservations');
select is((select ciphertext from amux.app_secrets where id=:'sid'),'sealed-test','unknown outcome retains secret');
rollback to before_unknown;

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
select pg_temp.complete(:'lease');
select is((select count(*) from amux.app_api_environment_identities where app_environment_id=:'et'),0::bigint,'successful finish releases both slots');
select ok(not exists(select from amux.app_secrets where id=:'sid'),'retired secret deleted');
select is((select count(*) from amux.app_api_identity_retirements r where operation_id=:'op' and retired_at is not null
 and to_jsonb(r)::text not like '%sealed-test%'),2::bigint,'both retirements audited without ciphertext');
select is((amux.app_api_environment_identity(:'env',:'a',:'ea','provider')).reservation_id,:'sibling'::uuid,'sibling provider unaffected');
select is((amux.app_api_environment_identity(:'env',:'a',:'ea','caller')).reservation_id,:'initial_caller'::uuid,'sibling Caller and secret remain valid');
select is(amux.app_api_confirm_withdrawal(:'c'),false,'late ACK rejected');

select generation gen,gen_random_uuid() rid,gen_random_uuid() fresh from amux.app_environments where id=:'et' \gset
set local role service_role;
savepoint replay;
select throws_ok(format($q$insert into amux.app_secrets(id,app_id,app_environment_id,kind,ciphertext,encryption_version)
 values(%L,%L,%L,%L,%L,2)$q$,secret_id,:'a',:'et',format('app_api_caller:%s:%s:v1',:'env',:'a'),ciphertext),
 '23514','retired_identity','reject direct replay of '||label)
from (values (:'fresh','sealed-test','retired ciphertext'),(:'sid','sealed-new','retired ID')) t(secret_id,ciphertext,label);
rollback to replay;
select throws_ok(format($q$select amux.app_api_issue_environment_caller(%L,%L,%L,%L,%L,%L,'sealed-new')$q$,
 :'env',:'a',:'et',:'gen',:'issue_req',:'fresh'),'PT409','stale_api_issuance','original issue request cannot be reused with new generation');
select throws_ok(format($q$select amux.app_api_issue_environment_caller(%L,%L,%L,%L,%L,%L,%L)$q$,
 :'env',:'a',:'et',:'gen',:'rid',secret_id,ciphertext),'23514',null,'cannot reuse '||label)
from (values (:'sid','sealed-new','retired secret ID'),(:'fresh','sealed-test','retired ciphertext')) t(secret_id,ciphertext,label);
select throws_ok(format($q$select amux.app_api_stage_environment_identity(%L,%L,%L,'provider',null,%L,%L)$q$,
 :'gw2',:'a',:'et',key_id,thumbprint),'23514',null,'cannot reuse '||label)
from (values ('test',repeat('z',43),'retired key ID'),('new',repeat('y',43),'retired thumbprint')) t(key_id,thumbprint,label);
select amux.app_api_issue_environment_caller(:'env',:'a',:'et',:'gen',:'rid',:'fresh','sealed-new') replacement \gset
select isnt(:'replacement'::uuid,:'caller'::uuid,'new Caller reservation');
select is(amux.app_api_issue_environment_caller(:'env',:'a',:'et',:'gen',:'rid',:'fresh','sealed-new'),:'replacement'::uuid,'issuance retry stable');
select isnt(amux.app_api_stage_environment_identity(:'gw2',:'a',:'et','provider',null,'new',repeat('z',43)),:'provider'::uuid,'fresh Provider reservation');
select is(amux.app_api_confirm_withdrawal(:'c'),false,'old ACK cannot retire replacement');
reset role;
select is((select ciphertext from amux.app_secrets where id=:'fresh' and revoked_at is null and encryption_version=2),'sealed-new','replacement remains active');
select is((amux.app_api_environment_identity(:'env',:'a',:'et','caller')).reservation_id,:'replacement'::uuid,'replacement resolves in original environment');
update amux.app_environments set current_deployment_id=:'dep' where id=:'et';
select ok(not amux.app_api_confirm_environment_edge(:'edge_req',side,:'ctx'),'replacement rejects retired '||side||' proof')
 from unnest(array['caller','provider','gateway']) side;
select ok(not amux.app_api_environment_edge_ready(:'edge'),'replacement with same deployment pointer cannot resurrect access');
select * from finish();
rollback;
