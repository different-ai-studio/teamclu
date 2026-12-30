begin;
select no_plan();
\i fixtures/app_api_apig_synthetic.psql
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
select has_table('amux','app_api_apig_jobs','APIG tasks isolated from Kong leases');
select ok(not exists(select from amux.app_api_environment_edges)
 and not exists(select from amux.app_api_environment_identities),'bootstrap grants nothing');
select gen_random_uuid() req,gen_random_uuid() sid \gset
select format('select amux.app_api_apig_grant(%L,%L,%L,%L,%L,%L,''GET'',%L,%L,%L,%L,repeat(''Q'',95)||''='')',
 :'actor',:'a',:'ea',:'b',:'eb',:'op',:'path',:'req',:'env',:'sid') grant_sql \gset
select format('select amux.app_api_revoke_environment_edge(%L,%L)',:'actor',:'req') revoke_sql \gset
select count(*) old_jobs from amux.app_api_jobs \gset
set local role service_role;
select throws_ok(:'grant_sql','PT409','apig_gateway_unavailable','no implicit gateway switch');
reset role;
insert into amux.app_api_apig_gateways values(:'env','gw-test','123','cn-hangzhou','env','api');
select throws_ok($$update amux.app_api_apig_gateways set instance_id='other'$$,'23514','immutable_apig_instance','pin instance');
savepoint c1;
insert into amux.app_environment_fc_state values (:'a',:'ea','123','cn-hangzhou','id','caller','adopting');
set local role service_role;
select throws_ok(:'grant_sql','PT409','apig_versioned_app','C1 adoption prevents caller enrollment');
rollback to c1;
insert into amux.app_environment_fc_state values (:'b',:'eb','123','cn-hangzhou','id','target','stable');
set local role service_role;
select throws_ok(:'grant_sql','PT409','apig_versioned_app','stable C1 target cannot enter legacy deployment');
rollback to c1;
savepoint cross_team;
\set other_team '00000000-0000-0010-0000-000000000022'
\set foreign_app '00000000-0000-0010-0000-000000000023'
insert into amux.teams(id,slug,name,oid) values (:'other_team','remote-team','Remote team',:'team');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values
 ('00000000-0000-0010-0000-000000000404',:'other_team','member',:'admin','Other team');
insert into amux.members(id,status) values ('00000000-0000-0010-0000-000000000404','active');
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,app_code)
 values(:'foreign_app',:'other_team','00000000-0000-0010-0000-000000000404','Remote caller','remote-caller',
 'static_web',:'team','a-7m2q9vx4n8p5');
select amux.initial_app_environment(:'foreign_app') foreign_env \gset
insert into amux.app_environment_gateways values(:'foreign_app',:'foreign_env',:'env'),(:'foreign_app',:'foreign_env',:'other'::uuid);
select (amux.app_api_ensure_caller_v2(:'env',:'foreign_app',:'foreign_env','first',gen_random_uuid(),'fixture')).id cid \gset
select (amux.app_api_ensure_caller_v2(:'other',:'foreign_app',:'foreign_env','next',gen_random_uuid(),'fixture')).id cid2 \gset
select is((select count(distinct gateway_environment_id) from amux.app_api_apig_legacy
 where legacy_id in (:'cid',:'cid2') and app_environment_id=:'foreign_env' and difference is null),
 2::bigint,'two legacy gateways preserve both IDs with the confirmed initial environment');
set local role service_role;
select throws_ok(replace(replace(:'grant_sql',:'a',:'foreign_app'),:'ea',:'foreign_env'),'PT404',null,'cross-team denied');
rollback to cross_team;
update amux.app_environments set protected=true where id=:'eb';
set local role service_role;
select throws_ok(:'grant_sql','PT409',null,'protected target');
reset role;
update amux.app_environments set protected=false where id=:'eb';
set local role service_role;
select throws_ok(replace(:'grant_sql',:'actor',:'bob'),'PT403',null,'target writer denied');
select throws_ok(replace(:'grant_sql',:'ea',:'bt'),'PT404',null,'wrong caller environment');
select throws_ok(replace(:'grant_sql','GET','POST'),'PT409',null,'wrong method');
select throws_ok(replace(:'grant_sql',:'path',:'path'||'/more'),'PT409',null,'wrong path');
select throws_ok(replace(:'grant_sql',',95)',',2)'),'PT409',null,'issuance failure rolls back grant');
reset role;
select ok(not exists(select from amux.app_api_environment_edges)
 and not exists(select from amux.app_api_apig_jobs),'no partial work');
set local role service_role;
savepoint pending;
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path') legacy_scope \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',
 :'legacy_scope',gen_random_uuid()) old_edge \gset
select throws_ok(:'grant_sql','PT409','apig_legacy_edge','pending Kong edge cannot receive an APIG key');
rollback to pending;
savepoint legacy;
select amux.app_api_issue_environment_caller(:'env',:'a',:'ea',(:'scope'::jsonb->>'callerGeneration')::bigint,
 gen_random_uuid(),gen_random_uuid(),'legacy') legacy_id \gset
select throws_ok(:'grant_sql','PT409','apig_legacy_identity','never reuse a Basic key for APIG');
rollback to legacy;
select lives_ok(:'grant_sql','first grant before deploy');
select lives_ok(replace(:'grant_sql',:'sid',gen_random_uuid()::text),'duplicate discards unused ciphertext');
select throws_ok(replace(:'grant_sql',:'eb',:'bt'),'PT409',null,'same ID cannot change target');
reset role;
savepoint second_route;
select id stats_op from amux.app_api_operations where app_id=:'b' and path='/internal/api/v1/stats' \gset
select gen_random_uuid() stats_req \gset
set local role service_role;
select lives_ok(replace(replace(replace(:'grant_sql',:'op',:'stats_op'),:'req',:'stats_req'),
 :'path','/internal/api/v1/stats'),'same APIG caller can grant another route');
reset role;
select is((select count(*) from amux.app_api_apig_consumers),1::bigint,'one shared Consumer');
select is((select count(*) from amux.app_api_apig_routes),2::bigint,'different route keys');
rollback to second_route;
select is((select secret_id from amux.app_api_environment_identities),:'sid'::uuid,'one caller only');
select is((select count(*) from amux.app_api_scoped_key_jobs),0::bigint,'no provider key');
select is((select count(*) from amux.app_api_apig_jobs),1::bigint,'one task');
select is((select route_key from amux.app_api_apig_routes),concat(:'env',':',:'eb',':GET:',:'path'),'exact route identity');
select is((select scoped_projection from amux.app_api_environment_edges where id=:'req'),false,'not Kong');
select ok(not exists(select from pg_class where relnamespace='amux'::regnamespace
 and relname like 'app_api_apig_%' and relkind='r' and (not relrowsecurity or
 has_table_privilege(r,oid,'select,insert,update,delete,truncate,references,trigger'))),
 r||' has no APIG table access') from unnest(array['anon','authenticated','service_role']) r;
select ok(not exists(select from pg_proc where pronamespace='amux'::regnamespace
 and proname like 'app_api_apig_%' and has_function_privilege(r,oid,'execute')),r||' has no APIG RPC access')
 from unnest(array['anon','authenticated']) r;
set local role service_role;
select is(amux.app_api_apig_claim(:'env','worker',30),null::jsonb,'no deployment, no grant');
select throws_ok(replace(:'revoke_sql',:'actor',:'bob'),'PT403',null,'writer cannot revoke');
reset role;
-- Synthetic verified serving pointers. No provider key, trigger or Kong proof.
update amux.app_environments set generation=1 where id in (:'ea',:'eb');
insert into amux.app_environment_deployments(environment_id,status,generation,source_ref,verified_at,finished_at)
 select id,'succeeded',generation,'fixture',now(),now() from amux.app_environments where id in (:'ea',:'eb');
update amux.app_environments e set current_deployment_id=d.id,latest_attempt_id=d.id
 from amux.app_environment_deployments d where d.environment_id=e.id and e.id in (:'ea',:'eb');
select current_deployment_id ca,binding_revision cr,api_serving_epoch ce from amux.app_environments where id=:'ea' \gset
select current_deployment_id ta,binding_revision tr,api_serving_epoch te from amux.app_environments where id=:'eb' \gset
set local role service_role;
select is(amux.app_api_apig_claim(:'env','worker',30),null::jsonb,'serving alone cannot prove delivery');
select amux.app_api_scoped_binding(:'env',:'a',:'ea','caller') binding \gset
select ok(not amux.app_api_apig_deployed(:'req',1,:'binding',:'ca',:'ta',:'cr',:'tr'::bigint+1,:'ce',:'te'),'stale delivery denied');
select ok(amux.app_api_apig_deployed(:'req',1,:'binding',:'ca',:'ta',:'cr',:'tr',:'ce',:'te'),'exact delivery pinned');
reset role;
update amux.app_environments set current_deployment_id=null where id=:'ea';
update amux.app_environments set current_deployment_id=:'ca' where id=:'ea'
 returning api_serving_epoch ce_restored \gset
set local role service_role;
select ok(not amux.app_api_apig_deployed(:'req',1,:'binding',:'ca',:'ta',:'cr',:'tr',:'ce',:'te'),
 'caller pointer restored, reject old delivery');
select ok(amux.app_api_apig_deployed(:'req',1,:'binding',:'ca',:'ta',:'cr',:'tr',:'ce_restored',:'te'),
 'caller pointer restored, accept freshly verified delivery');
reset role;
update amux.app_environments set current_deployment_id=null where id=:'eb';
update amux.app_environments set current_deployment_id=:'ta' where id=:'eb'
 returning api_serving_epoch te_restored \gset
set local role service_role;
select ok(not amux.app_api_apig_deployed(:'req',1,:'binding',:'ca',:'ta',:'cr',:'tr',:'ce_restored',:'te'),
 'target pointer restored, reject old delivery');
select ok(amux.app_api_apig_deployed(:'req',1,:'binding',:'ca',:'ta',:'cr',:'tr',:'ce_restored',:'te_restored'),
 'target pointer restored, accept freshly verified delivery');
select amux.app_api_apig_claim(:'env','worker',30) claim \gset
select is(:'claim'::jsonb->>'edgeId',:'req','service leases verified grant');
select is(amux.app_api_apig_claim(:'env','second',30),null::jsonb,'no duplicate claims');
reset role;
update amux.app_environments set generation=generation+1 where id=:'eb';
insert into amux.app_environment_deployments(environment_id,status,generation,source_ref,verified_at,finished_at)
 select id,'succeeded',generation,'replacement',now(),now() from amux.app_environments where id=:'eb'
 returning id replacement \gset
update amux.app_environments set current_deployment_id=:'replacement',latest_attempt_id=:'replacement'
 where id=:'eb' returning binding_revision tr2,api_serving_epoch te2 \gset
set local role service_role;
select ok(not amux.app_api_apig_deployed(:'req',1,:'binding',:'ca',:'replacement',:'cr',:'tr2',:'ce_restored',:'te2'),'cannot steal live lease');
reset role;
update amux.app_api_apig_jobs set lease_until=clock_timestamp()-interval '1 second';
set local role service_role;
select is(amux.app_api_apig_claim(:'env','stale',30),null::jsonb,'expired claim cannot reuse old serving context');
select ok(amux.app_api_apig_deployed(:'req',1,:'binding',:'ca',:'replacement',:'cr',:'tr2',:'ce_restored',:'te2'),'fresh delivery can replace expired work');
select amux.app_api_apig_claim(:'env','retry',30) retry \gset
select (:'retry'::jsonb->>'jobId') job,(:'retry'::jsonb->>'lease') lease \gset
select ok(not amux.app_api_apig_current(:'job',1,(:'claim'::jsonb->>'lease')::uuid),'old worker fenced');
select ok(amux.app_api_apig_current(:'job',1,:'lease'),'new lease usable');
savepoint ambiguous;
reset role;
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(:'other',:'b',:'eb','secondary.test');
set local role service_role;
select ok(not amux.app_api_apig_current(:'job',1,:'lease'),'new ambiguous placement invalidates lease');
rollback to ambiguous;
savepoint success;
select ok(amux.app_api_apig_finish(:'job',1,:'lease',repeat('a',64),'consumer','service','route','rule'),'verified ACK');
reset role;
select is((select rule_id from amux.app_api_apig_rules where edge_id=:'req'),'rule','mapped rule');
rollback to success;
select ok(amux.app_api_revoke_environment_edge(:'actor',:'req'),'revoke with lease in flight');
select ok(amux.app_api_revoke_environment_edge(:'actor',:'req'),'duplicate revoke');
select ok(not amux.app_api_apig_finish(:'job',1,:'lease',repeat('a',64),'consumer','service','route','rule'),'stale ACK fenced');
select amux.app_api_apig_claim(:'env','withdraw',30) withdrawal \gset
select is(:'withdrawal'::jsonb->>'revision','2','one withdrawal');
select ok(amux.app_api_apig_finish((:'withdrawal'::jsonb->>'jobId')::uuid,2,(:'withdrawal'::jsonb->>'lease')::uuid,
 repeat('b',64),null,null,null,null),'acknowledge withdrawn relationship');
select throws_ok(:'grant_sql','PT409',null,'no replay after withdrawal');
reset role;
select is((select count(*) from amux.app_api_jobs),:'old_jobs'::bigint,'Kong queue unchanged');
select is((select count(*) from amux.app_api_apig_rules where rule_id is not null),0::bigint,'no stale cloud ID');
select * from finish();
rollback;
