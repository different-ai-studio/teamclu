begin;
select no_plan();
\i fixtures/app_api_b1_inventory.sql
select is((select count(*) from amux.app_api_environment_edges),0::bigint,'zero initial grants');
-- Read the owner's placement independently of the service's origin resolver.
select gateway_host prod_host from amux.app_api_scoped_placements
 where gateway_environment_id=:'env' and app_id=:'b' and app_environment_id=:'eb' \gset
select gateway_host test_host from amux.app_api_scoped_placements
 where gateway_environment_id=:'env' and app_id=:'b' and app_environment_id=:'bt' \gset
set local role service_role;
-- Snapshot gateways are ready legacy enrollments. Check scoped placement
-- and identity independently for both endpoints of both edges.
select is(amux.read_environment_snapshot(:'actor',app,environment)->'gatewayEnvironmentIds',
 '[]'::jsonb,label||' snapshot has no legacy gateways')
from (values (:'a'::uuid,:'ea'::uuid,'A.Test'),(:'a',:'ap','A.Prod'),
             (:'b',:'eb','B.Prod'),(:'b',:'bt','B.Test')) e(app,environment,label);
select ok((placement#>'{caller,gatewayEnvironmentIds}') ? :'env'
 and (placement#>'{target,gatewayEnvironmentIds}') ? :'env'
 and amux.app_api_scoped_binding(:'env',:'a',ce,'caller') is not null
 and amux.app_api_scoped_binding(:'env',:'b',te,'provider') is not null,
 label||' has scoped placement and identities on G')
from (values (:'ea'::uuid,:'eb'::uuid,'Test to Prod'),(:'ap',:'bt','Prod to Test')) e(ce,te,label)
cross join lateral amux.app_api_scoped_placement(:'actor',:'a',ce,:'b',te,:'op','GET',:'path') placement;
select lives_ok(:'lookup','A.Test to B.Prod resolves');
select lives_ok(replace(replace(:'lookup',:'ea',:'ap'),:'eb',:'bt'),'A.Prod to B.Test resolves');
select isnt(:'prod_host'::text,:'test_host'::text,'two distinct provider hosts');
select is(:'scope'::jsonb->>'gatewayEnvironmentId',:'env','Test to Prod selects G');
select is(:'sibling'::jsonb->>'gatewayEnvironmentId',:'env','Prod to Test selects G');
select is(amux.app_api_scoped_binding(:'env',:'a',:'ea','caller')->>'secretId',:'sid','Test caller secret');
select is(amux.app_api_scoped_binding(:'env',:'a',:'ap','caller')->>'secretId',:'psid','Prod caller secret');
select is((select array[o->>'gatewayHost',o->>'upstreamOrigin']
 from amux.app_api_scoped_origin(:'env',:'b',:'eb') o),
 array[:'prod_host','https://b-prod.cn-hangzhou-vpc.fcapp.run'],'B.Prod Host and upstream match its placement on G');
select is((select array[o->>'gatewayHost',o->>'upstreamOrigin']
 from amux.app_api_scoped_origin(:'env',:'b',:'bt') o),
 array[:'test_host','https://b-test.cn-hangzhou-vpc.fcapp.run'],'B.Test Host and upstream match its placement on G');
select throws_ok(format('insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(%L,%L,%L,''secondary.test'')',:'other',:'b',:'eb'),'42501',null,'service cannot add a gateway');
select throws_ok('delete from amux.app_api_scoped_placements','42501',null,'service cannot remove placements');
select throws_ok('update amux.app_api_scoped_origins set trigger_id=''other''','42501',null,'service cannot replace triggers');
select throws_ok(replace(:'lookup',quote_literal(:'ea'),'null'),'PT404',null,'caller ID required');
select throws_ok(replace(:'lookup',quote_literal(:'eb'),'null'),'PT404',null,'target ID required');
select throws_ok(replace(:'lookup',:'path','/internal/api/v1/teamclu-readiness'),
 'PT409','app_api_reserved_probe','readiness excluded from published API');
reset role;

savepoint placement;
delete from amux.app_api_scoped_placements where app_environment_id=:'ea' and gateway_environment_id=:'env';
select throws_ok(:'lookup','PT409','app_api_ambiguous_environment','no common gateway despite earlier bootstrap');
rollback to placement;
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 values(:'other',:'b',:'eb','secondary.test');
select throws_ok(:'lookup','PT409','app_api_ambiguous_environment','two common gateways even if only G is ready');
select lives_ok(replace(replace(:'lookup',:'ea',:'ap'),:'eb',:'bt'),'sibling still resolves');
rollback to placement;
update amux.app_api_scoped_origins set function_id='fc-850' where app_environment_id=:'eb';
select ok(amux.app_api_scoped_origin(:'env',:'b',:'eb') is null,'sibling function cannot serve Prod');
rollback to placement;
select throws_ok(format('update amux.app_api_scoped_origins set attempt_id=%L where app_environment_id=%L',
 (select current_deployment_id from amux.app_environments where id=:'bt'),:'eb'),
 '23503',null,'verified sibling attempt cannot be used for Prod');

insert into amux.app_environment_deployments(environment_id,status,generation)
 values(:'eb','running',2) returning id pending \gset
select throws_ok(format('update amux.app_api_scoped_origins set attempt_id=%L where app_environment_id=%L',
 :'pending',:'eb'),'23503',null,'same-environment pending attempt lacks verified_id');
rollback to placement;

-- Copy a source that actually has a credential and an explicit grant intent.
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'scope',gen_random_uuid());
select amux.app_api_scoped_origin(:'env',:'b',:'eb') prod \gset
update amux.app_environments set name='Renamed' where id=:'eb';
update amux.apps set default_environment_id=:'bt' where id=:'b';
update amux.apps set default_environment_id=:'ap' where id=:'a';
select is(amux.app_api_scoped_origin(:'env',:'b',:'eb'),:'prod'::jsonb,'rename and default switch retain origin');
select ok(exists(select from amux.app_api_environment_edges where caller_app_environment_id=:'ea'
 and target_app_environment_id=:'eb' and revoked_at is null)
 and (select count(*)=1 from amux.app_api_environment_edges),'no transfer to new defaults');

insert into amux.app_forge_repos(app_id,remote_url,auth_kind) values(:'a','https://fixture.invalid/repo.git','gitea_deploy_key');
insert into amux.teams(id,slug,name,oid) values(gen_random_uuid(),'copy-team','Copy team',:'team') returning id dest \gset
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values(gen_random_uuid(),:'dest','member',:'admin','Copy actor') returning id member \gset
insert into amux.members(id,status) values(:'member','active');
select amux.app_copy_scope(:'admin',:'a',:'dest',:'ea','key','Copy','copy',null)->'source' source \gset
select amux.app_copy_scope(:'admin',:'a',:'dest',:'ea','key','Copy','copy',:'source'::jsonb||
 jsonb_build_object('sha',repeat('a',40),'tree',repeat('b',40),'schemaRef',null,'repositoryId','17'))#>>'{job,id}' job \gset
select lease_token token from amux.app_copy_claim(clock_timestamp()+interval '1 minute') \gset
select is((amux.app_copy_worker_checkpoint(:'job',:'token','snapshot_pinned',jsonb_build_object('sourceOrgId',:'team',
 'sourceSlug','receipt-a','sourceGitOwner','org','targetGitOwner','org','sourceCommitSha',repeat('a',40),
 'sourceInfraProfile',null,'targetInfraProfile',null),null)).stage,
 'snapshot_pinned','copy advances to snapshot_pinned');
select is((amux.app_copy_worker_checkpoint(:'job',:'token','snapshot_validated',jsonb_build_object('treeId',repeat('b',40)),null)).stage,
 'snapshot_validated','copy advances to snapshot_validated');
select is((amux.app_copy_worker_checkpoint(:'job',:'token','git_ready',
 jsonb_build_object('remoteUrl','ssh://git@example.invalid/target.git','targetCommitSha',repeat('c',40)),null)).stage,
 'git_ready','copy advances to git_ready');
select is((amux.app_copy_worker_checkpoint(:'job',:'token','schema_ready','{"schemaProvisioned":false}',null)).stage,
 'schema_ready','copy advances to schema_ready');
select is((amux.app_copy_worker_checkpoint(:'job',:'token','verified','{}',null)).stage,
 'verified','copy advances to verified');
select (amux.app_copy_worker_publish(:'job',:'token')).target_app_id target \gset
select amux.initial_app_environment(:'target') copied \gset
select ok(:'copied'<>:'ea' and not exists(select from amux.app_secrets where app_id=:'target')
 and not exists(select from amux.app_api_environment_identities where app_id=:'target')
 and not exists(select from amux.app_api_scoped_placements where app_id=:'target')
 and not exists(select from amux.app_api_environment_edges where :'target' in (caller_app_id,target_app_id)),
 'copy inherits no secrets, identities, placement or grants');
select throws_ok(format('select amux.app_api_scoped_placement(%L,%L,%L,%L,%L,%L,''GET'',%L)',
 :'actor',:'target',:'copied',:'b',:'eb',:'op',:'path'),'PT404',null,'cross-team pair rejected');

-- Use the independent, single-environment copy for the legacy namespace.
insert into amux.app_environment_gateways values(:'target',:'copied',:'env');
select (amux.app_api_ensure_caller_v2(:'env',:'target',:'copied','old',gen_random_uuid(),'fixture')).id cid \gset
insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state)
 values(:'env',:'dest',:'target','caller','ready') returning reservation_id legacy \gset
select is((amux.app_api_environment_identity(:'env',:'target',:'copied','caller')).reservation_id,
 :'legacy'::uuid,'legacy identity resolves before suspension');
update amux.app_api_enrollments set state='suspended' where reservation_id=:'legacy';
select ok((amux.app_api_environment_identity(:'env',:'target',:'copied','caller')).reservation_id is null
 and exists(select from amux.app_api_callers where id=:'cid'),'suspension denies access and retains old caller');
select is(amux.app_api_scoped_binding(:'env',:'a',:'ea','caller')->>'reservationId',:'rid',
 'original Test caller survives copy, default switch and legacy suspension');
select * from finish();
rollback;
