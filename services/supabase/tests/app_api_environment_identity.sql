begin;
select no_plan();
select has_table('amux','app_api_environment_identities','staged identities isolated from publisher');
select has_function('amux','app_api_environment_identity',array['uuid','uuid','uuid','text'],'environment resolver');
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_1b.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','initial','main') returning id ea \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','initial','main') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
insert into amux.app_api_environments(name) values ('secondary') returning id gw2 \gset
insert into amux.app_environment_gateways values (:'b',:'eb',:'env'),(:'b',:'eb',:'gw2');
select (amux.app_api_ensure_caller(:'env',:'b','legacy','sealed')).id cid \gset
select (amux.app_api_ensure_caller(:'gw2',:'b','legacy','other')).id cid2 \gset
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state)
 values(:'env',:'team',:'b','caller','ready') returning reservation_id r \gset
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state)
 values(:'gw2',:'team',:'b','caller','ready') returning reservation_id r2 \gset
select is((amux.app_api_environment_identity(:'env',:'b',:'eb','caller')).reservation_id,:'r'::uuid,'bound V1 before cutover');
select throws_ok(format($q$insert into amux.app_api_environment_identities(environment_id,app_id,app_environment_id,role,key_id,thumbprint)
 values(%L,%L,%L,'provider','staged',repeat('x',43))$q$,:'env',:'b',:'eb'),'23514','identity_scope_mismatch','cannot stage before cutover');
select is(pg_temp.cutover(true,pg_temp.secret_check_id()),'enabled','A2 cutover succeeds with old callers');
select is((amux.app_api_environment_identity(:'gw2',:'b',:'eb','caller')).reservation_id,:'r2'::uuid,'second gateway preserved');
select is((select ciphertext from amux.app_api_callers c join amux.app_secrets s on c.secret_id=s.id where c.id=:'cid'),'sealed','legacy ciphertext unchanged');
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset
insert into amux.app_api_gateway_candidates values (:'a',:'ea',:'env'),(:'a',:'et',:'env');
select format('app_api_caller:%s:%s:v1',:'env',:'a') kind \gset
insert into amux.app_secrets(app_id,app_environment_id,kind,ciphertext,encryption_version)
 values(:'a',:'ea',:'kind','new1',2) returning id s1 \gset
insert into amux.app_secrets(app_id,app_environment_id,kind,ciphertext,encryption_version)
 values(:'a',:'et',:'kind','new2',2) returning id s2 \gset
select ok(not has_function_privilege('authenticated','amux.app_api_stage_environment_identity(uuid,uuid,uuid,text,uuid,text,text)','execute'),'no client staging');
set local role service_role;
select throws_ok(format($q$select amux.app_api_stage_environment_identity(%L,%L,%L,'caller',%L,null,null)$q$,:'env',:'a',:'et',:'s1'),
 '23514','identity_secret_mismatch','cannot pin initial secret to Test');
select throws_ok(format($q$select amux.app_api_stage_environment_identity(%L,%L,%L,'provider',null,'other',repeat('x',43))$q$,:'gw2',:'a',:'et'),
 '23514','identity_scope_mismatch','must be an eligible gateway');
select amux.app_api_stage_environment_identity(:'env',:'a',:'ea','caller',:'s1',null,null) ra \gset
select amux.app_api_stage_environment_identity(:'env',:'a',:'et','caller',:'s2',null,null) rt \gset
select is(amux.app_api_stage_environment_identity(:'env',:'a',:'et','caller',:'s2',null,null),:'rt'::uuid,'retry preserves reservation');
select amux.app_api_stage_environment_identity(:'env',:'a',:'ea','provider',null,'primary',repeat('x',43)) rp \gset
select amux.app_api_stage_environment_identity(:'env',:'a',:'et','provider',null,'test',repeat('y',43)) rpt \gset
select throws_ok(format($q$select amux.app_api_stage_environment_identity(%L,%L,%L,'provider',null,'new',repeat('z',43))$q$,:'env',:'a',:'et'),
 'PT409','identity_conflict','retry cannot rotate provider');
reset role;
select is((amux.app_api_environment_identity(:'env',:'a',:'et','provider')).thumbprint,repeat('y',43),'independent signing reference');
select is((amux.app_api_environment_identity(:'env',:'a',:'et','caller')).reservation_id,:'rt'::uuid,'independent caller');
select is((amux.app_api_environment_identity(:'gw2',:'a',:'et','caller')).reservation_id,null,'never choose another gateway');
select is((amux.app_api_environment_identity(:'env',:'b',:'et','caller')).reservation_id,null,'reject foreign environment');
select is((select count(*) from amux.app_api_callers where app_id=:'a'),0::bigint,'legacy publisher cannot see new callers');
select throws_ok(format($q$select amux.app_api_ensure_caller_v2(%L,%L,%L,'legacy',gen_random_uuid(),'fixture')$q$,:'env',:'a',:'et'),
 '23514','caller_environment_mismatch','no legacy writer fallback');
-- Exercise the B1 successful uninstall checkpoint after the exact A2 revocation.
insert into amux.app_environment_deployments(environment_id,status,verified_at)
 values(:'et','succeeded',now()) returning id dep \gset
update amux.app_environments set current_deployment_id=:'dep' where id=:'et';
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,external_id)
 values(:'et','function','123','cn-hangzhou','function:fixture','fixture'),
       (:'et','trigger','123','cn-hangzhou','trigger:fixture','http-fixture');
select throws_ok(format($q$insert into amux.app_environment_operations(app_id,environment_id,generation,actor_id,binding_revision,kind,request_key,begin_hash,state)
 select app_id,id,generation,'00000000-0000-0010-0000-000000000401',binding_revision,'undeploy','off','fixture','pending'
 from amux.app_environments where id=%L$q$,:'et'),'55000','api_withdrawal_required','do not start uninstall with live caller');
update amux.app_secrets set revoked_at=now() where id=:'s2';
select is((amux.app_api_environment_identity(:'env',:'a',:'et','caller')).reservation_id,null,'revoked reference fails closed');
select is((amux.app_api_environment_identity(:'env',:'a',:'ea','caller')).reservation_id,:'ra'::uuid,'initial unaffected');
select ok(not has_table_privilege('service_role','amux.app_api_environment_identities','insert'),'no direct issuance');
select ok(not has_function_privilege('authenticated','amux.app_api_environment_identity(uuid,uuid,uuid,text)','execute'),'private resolver');
select throws_ok(format($q$select amux.app_api_stage_environment_identity(%L,%L,%L,'caller',%L,null,null)$q$,:'env',:'a',:'et',:'s2'),
 '23514','identity_secret_mismatch','retry cannot reuse revoked secret');
insert into amux.app_environment_operations(app_id,environment_id,generation,actor_id,binding_revision,kind,request_key,begin_hash,state)
 select app_id,id,generation,'00000000-0000-0010-0000-000000000401',binding_revision,'undeploy','off','fixture','pending'
 from amux.app_environments where id=:'et' returning amux.operation_fence(app_environment_operations) f \gset
select is((select state from amux.app_api_environment_identities where reservation_id=:'rpt'),'waiting_deploy','pending work keeps reservation');
select is((amux.app_api_environment_identity(:'env',:'a',:'et','provider')).reservation_id,null,'pending removal blocks proof');
select throws_ok(format($q$select amux.app_api_stage_environment_identity(%L,%L,%L,'provider',null,'test',repeat('y',43))$q$,:'env',:'a',:'et'),
 '23514','identity_scope_mismatch','cannot register during uninstall');
select amux.environment_uninstall('claim',:'f')->'lease' lease \gset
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
select is((select state from amux.app_api_environment_identities where reservation_id=:'rt'),'suspended','withdrawn caller remains pinned after uninstall');
select is((amux.app_api_environment_identity(:'env',:'a',:'ea','provider')).reservation_id,:'rp'::uuid,'sibling provider unaffected');
select is((amux.app_api_environment_identity(:'env',:'a',:'et','provider')).reservation_id,null,'suspension closes only this identity');
select throws_ok(format($q$select amux.app_api_stage_environment_identity(%L,%L,%L,'provider',null,'test',repeat('y',43))$q$,:'env',:'a',:'et'),
 'PT409','identity_conflict','retry cannot reactivate suspended provider');
select * from finish();
rollback;
