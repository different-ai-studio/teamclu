begin;
select no_plan();
select ok(coalesce(has_function_privilege('service_role',to_regprocedure('amux.app_api_confirm_environment_edge(uuid,text,jsonb)'),'execute'),false),'service can confirm staged evidence');
\i fixtures/app_api_catalog.sql
\set actor '00000000-0000-0010-0000-000000000401'
\set bob '00000000-0000-0010-0000-000000000402'
\set path '/internal/api/v1/items'
select pg_temp.catalog('draft',pg_temp.draft(0,'edge')) draft \gset
select pg_temp.catalog('publish',pg_temp.publish(:'draft'));
select id op from amux.app_api_operations where app_id=:'b' and path=:'path' \gset
insert into amux.app_environments(app_id,name) values(:'a','Test') returning id ea \gset
insert into amux.app_environments(app_id,name) values(:'b','Prod') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 values(:'a',:'ea','active','fixture'),(:'b',:'eb','active','fixture');
savepoint before_edge;
insert into amux.app_api_gateway_candidates(app_id,app_environment_id,gateway_environment_id)
 values(:'a',:'ea',:'env'),(:'b',:'eb',:'env');
insert into amux.app_api_environment_operations(app_id,app_environment_id,gateway_environment_id,operation_id)
 values(:'b',:'eb',:'env',:'op');
select gen_random_uuid() edge,gen_random_uuid() req,gen_random_uuid() retry \gset
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path') scope \gset
select format('select amux.app_api_prepare_environment_edge(%L,%L,%L,%L,%L,%L,''GET'',%L,%L,%L)',
 :'actor',:'a',:'ea',:'b',:'eb',:'op',:'path',:'scope',:'edge') prepare_sql \gset
select lives_ok(:'prepare_sql','first explicit Test to Prod intent without either credential');
select lives_ok(:'prepare_sql','retry same intent');
select is((select count(*) from amux.app_api_environment_edge_audit),1::bigint,'one audit on retry');
select ok(not amux.app_api_environment_edge_ready(:'edge'),'intent does not grant access');
select throws_ok(format('select amux.app_api_begin_environment_edge(%L,%L,%L)',:'actor',:'edge',:'req'),
 'PT409',null,'missing deployments cannot start confirmation');
select ok(not has_table_privilege('service_role','amux.app_api_environment_edges','update')
 and not has_function_privilege('authenticated','amux.app_api_confirm_environment_edge(uuid,text,jsonb)','execute')
 and not has_function_privilege('anon','amux.app_api_revoke_environment_edge(uuid,uuid)','execute'),'private receipts');
insert into amux.app_environment_deployments(environment_id,status,verified_at)
 values(:'ea','succeeded',now()),(:'eb','succeeded',now());
update amux.app_environments e set current_deployment_id=d.id from amux.app_environment_deployments d
 where d.environment_id=e.id;
select throws_ok(:'prepare_sql','PT409',null,'retry cannot reuse pre-deploy snapshots');
select throws_ok(format('select amux.app_api_begin_environment_edge(%L,%L,%L)',:'actor',:'edge',:'req'),
 'PT409',null,'missing credentials cannot start confirmation');
insert into amux.app_environment_gateways values(:'a',:'ea',:'env'),(:'b',:'eb',:'env');
select (amux.app_api_ensure_caller(:'env',:'a','first','synthetic')).id;
insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem)
 values(:'env',:'team',:'b','provider',E'-----BEGIN PUBLIC KEY-----\nU1BLSQ==\n-----END PUBLIC KEY-----\n');
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state,thumbprint)
 values(:'env',:'team',:'a','caller','ready',null),(:'env',:'team',:'b','provider','ready',repeat('w',43));
set local role service_role;
select amux.app_api_begin_environment_edge(:'actor',:'edge',:'req') ctx \gset
select is(amux.app_api_begin_environment_edge(:'actor',:'edge',:'req'),:'ctx'::jsonb,'same request returns same proof challenge');
select ok(not amux.app_api_confirm_environment_edge(:'req','caller',:'ctx'::jsonb-'callerGeneration'),'incomplete proof rejected');
select ok(amux.app_api_confirm_environment_edge(:'req','caller',:'ctx'),'caller proof');
select ok(amux.app_api_confirm_environment_edge(:'req','provider',:'ctx'),'provider proof');
select ok(not amux.app_api_environment_edge_ready(:'edge'),'gateway required');
select ok(amux.app_api_confirm_environment_edge(:'req','gateway',:'ctx'),'gateway acknowledgement');
select ok(amux.app_api_confirm_environment_edge(:'req','gateway',:'ctx'),'duplicate acknowledgement');
select ok(amux.app_api_environment_edge_ready(:'edge'),'three current proofs');
reset role;
select is((select count(*) from amux.app_api_environment_edge_audit where action='gateway'),1::bigint,'duplicate proof audited once');
savepoint stale;
update amux.app_api_environments set generation=generation+1 where id=:'env';
select ok(not amux.app_api_confirm_environment_edge(:'req','gateway',:'ctx'),'gateway generation changed');
rollback to stale;
update amux.app_environments set generation=generation+1 where id=:'ea';
select ok(not amux.app_api_confirm_environment_edge(:'req','caller',:'ctx'),'late callback after new deploy attempt');
select ok(amux.app_api_environment_edge_ready(:'edge'),'failed attempt retains confirmed serving facts');
savepoint stale;
update amux.app_environments set current_deployment_id=null where id=:'eb';
select ok(not amux.app_api_environment_edge_ready(:'edge'),'uninstall stops access');
update amux.app_environments set current_deployment_id=(select id from amux.app_environment_deployments where environment_id=:'eb') where id=:'eb';
select ok(not amux.app_api_environment_edge_ready(:'edge'),'pointer restoration cannot resurrect old facts');
rollback to stale;
select amux.app_api_begin_environment_edge(:'actor',:'edge',:'retry') fresh \gset
select ok(not amux.app_api_confirm_environment_edge(:'retry','caller',:'ctx'),'cross-request replay rejected');
select ok(not amux.app_api_confirm_environment_edge(:'req','gateway',:'ctx'),'superseded callback rejected');
savepoint stale;
update amux.app_api_environment_operations set binding_version=binding_version+1 where operation_id=:'op';
select ok(not amux.app_api_confirm_environment_edge(:'retry','caller',:'fresh'),'route rebind fences pending proof');
select throws_ok(format('select amux.app_api_begin_environment_edge(%L,%L,gen_random_uuid())',:'actor',:'edge'),
 'PT409',null,'changed route binding requires a new grant');
rollback to stale;
update amux.app_api_environment_operations set route_id=gen_random_uuid() where operation_id=:'op';
select throws_ok(format('select amux.app_api_begin_environment_edge(%L,%L,gen_random_uuid())',:'actor',:'edge'),
 'PT409',null,'replacement route requires a new grant');
rollback to stale;
savepoint stale;
update amux.app_environments set frozen=true where id=:'eb';
select ok(not amux.app_api_environment_edge_ready(:'edge'),'freeze stops access');
select ok(not amux.app_api_confirm_environment_edge(:'retry','caller',:'fresh'),'freeze rejects pending proof');
rollback to stale;
savepoint stale;
update amux.app_api_enrollments set version=version+1 where app_id=:'a';
select ok(not amux.app_api_confirm_environment_edge(:'retry','caller',:'fresh'),'credential reservation changed');
rollback to stale;
select throws_ok(format('select amux.app_api_revoke_environment_edge(%L,%L)',:'bob',:'edge'),'PT403',null,'target write cannot revoke');
select ok(amux.app_api_revoke_environment_edge(:'actor',:'edge'),'explicit revoke');
select ok(amux.app_api_revoke_environment_edge(:'actor',:'edge'),'idempotent revoke');
select ok(not amux.app_api_confirm_environment_edge(:'retry','gateway',:'fresh'),'no resurrection after revoke');
select ok(not amux.app_api_environment_edge_ready(:'edge'),'revoked');
select is((select count(*) from amux.app_api_environment_edge_audit where action='revoke'),1::bigint,'one revoke event');
select is((select count(*) from amux.app_api_jobs),0::bigint,'no gateway jobs');

-- Cross-environment first grant with A2 switched. No B1 ready association
-- exists. A sibling deployment and an unrelated identity must stay isolated.
rollback to before_edge;
\i ../manual/app-secret-cutover-functions.psql
update amux.apps set default_environment_id=amux.initial_app_environment(id),
 default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select is(pg_temp.cutover(true,pg_temp.secret_check_id()),'enabled','enable scoped secrets');
savepoint initial_only;
select amux.app_api_bootstrap_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',
 array[:'env']::uuid[],array[:'env']::uuid[]) first_scope \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'first_scope',gen_random_uuid()) first_id \gset
select format('app_api_caller:%s:%s:v1',:'env',:'a') kind \gset
insert into amux.app_secrets(app_id,app_environment_id,kind,ciphertext,encryption_version)
 values(:'a',:'ea',:'kind','test',2) returning id first_sid \gset
select amux.app_api_stage_environment_identity(:'env',:'a',:'ea','caller',:'first_sid',null,null) first_rid \gset
select amux.app_api_stage_environment_identity(:'env',:'b',:'eb','provider',null,'first',repeat('a',43));
select throws_ok(format('insert into amux.app_lifecycle_operations(app_id,kind) values(%L,''undeploy'')',:'a'),
 '55000','api_withdrawal_required','A1 cannot start external cleanup with staged caller');
select throws_ok(format('insert into amux.app_lifecycle_operations(app_id,kind) values(%L,''delete'')',:'b'),
 '55000','api_withdrawal_required','A1 cannot delete with staged provider');
savepoint withdrawal;
update amux.app_api_environment_identities set state='suspended' where app_id=:'b';
select throws_ok(format($q$insert into amux.app_recycle_batches(app_id,deleted_by,deleted_at,purge_after,state,prior)
 values(%L,%L,now(),now()+interval '720 hours','recycled','{}')$q$,:'b',:'actor'),
 'PT409','api_withdrawal_required','retained provider prevents whole App recycle before cleanup');
rollback to withdrawal;
select is((amux.app_api_environment_identity(:'env',:'a',:'ea','caller')).reservation_id,:'first_rid'::uuid,'single environment can register without READY');
select throws_ok(format($q$insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state)
 values(%L,%L,%L,'caller','ready')$q$,:'env',:'team',:'a'),'23514','api_identity_namespace_conflict','cannot mix initial and legacy writers');
insert into amux.app_environments(app_id,name,branch) values(:'b','Test','main');
insert into amux.app_environment_deployments(environment_id,status,verified_at,artifact_digest)
 values(:'ea','succeeded',now(),'first'),(:'eb','succeeded',now(),'second');
update amux.app_environments e set current_deployment_id=d.id from amux.app_environment_deployments d where d.environment_id=e.id;
select amux.app_api_begin_environment_edge(:'actor',:'first_id',:'req') initial_proof \gset
select ok(amux.app_api_confirm_environment_edge(:'req','caller',:'initial_proof'),'single to multi confirmation');
update amux.app_environment_deployments set artifact_digest='changed' where environment_id=:'ea';
select ok(not amux.app_api_confirm_environment_edge(:'req','gateway',:'initial_proof'),'artifact evidence pinned');
rollback to initial_only;
insert into amux.app_environments(app_id,name,branch) values(:'a','Prod','main') returning id sibling \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','Test','main') returning id other \gset
set local role service_role;
select amux.app_api_bootstrap_environment_edge(:'actor',:'a',:'sibling',:'b',:'other',:'op','GET',:'path',
 array[:'env']::uuid[],array[:'env']::uuid[]) sibling_scope \gset
select amux.app_api_bootstrap_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',
 array[:'env']::uuid[],array[:'env']::uuid[]) multi \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'multi',gen_random_uuid()) grant_id \gset
reset role;
select format('app_api_caller:%s:%s:v1',:'env',:'a') kind \gset
insert into amux.app_secrets(app_id,app_environment_id,kind,ciphertext,encryption_version)
 values(:'a',:'ea',:'kind','test',2) returning id sid \gset
set local role service_role;
select amux.app_api_stage_environment_identity(:'env',:'a',:'ea','caller',:'sid',null,null);
select amux.app_api_stage_environment_identity(:'env',:'b',:'other','provider',null,'test',repeat('x',43));
reset role;
insert into amux.app_environment_deployments(environment_id,status,verified_at)
 values(:'ea','succeeded',now()),(:'eb','succeeded',now()),(:'other','succeeded',now());
update amux.app_environments e set current_deployment_id=d.id from amux.app_environment_deployments d
 where d.environment_id=e.id;
select throws_ok(format('select amux.app_api_begin_environment_edge(%L,%L,%L)',:'actor',:'grant_id',:'req'),
 'PT409',null,'sibling identity never substitutes for Prod');
set local role service_role;
select amux.app_api_stage_environment_identity(:'env',:'b',:'eb','provider',null,'prod',repeat('p',43));
select amux.app_api_begin_environment_edge(:'actor',:'grant_id',:'req') challenge \gset
select ok(amux.app_api_confirm_environment_edge(:'req','caller',:'challenge'),'scoped caller');
select ok(amux.app_api_confirm_environment_edge(:'req','provider',:'challenge'),'scoped provider');
reset role;
update amux.app_environments set current_deployment_id=null where id=:'other';
select ok(amux.app_api_confirm_environment_edge(:'req','gateway',:'challenge'),'Test uninstall cannot invalidate pending Prod proof');
update amux.app_environments set name='Renamed' where id=:'ea';
update amux.apps set default_environment_id=:'other' where id=:'b';
select ok(amux.app_api_environment_edge_ready(:'grant_id'),'rename and default switch preserve active edge');
update amux.app_secrets set revoked_at=now() where id=:'sid';
select ok(not amux.app_api_environment_edge_ready(:'grant_id'),'revoked caller immediately unavailable');
select ok(not amux.app_api_confirm_environment_edge(:'req','gateway',:'challenge'),'revoked caller rejects old proof');
select * from finish();
rollback;
