begin;
select no_plan();

-- Exercise the real B1 admission path, including an APIG placement without
-- a legacy dependency. A versioned request cannot take over this app.
savepoint gateway;
\i fixtures/app_api_b1_entrypoints.psql
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
insert into amux.app_api_apig_gateways values(:'env','gw-private','123','cn-hangzhou','env','api');
select gen_random_uuid() req,gen_random_uuid() sid,
 jsonb_build_object('callerAppId',:'a','callerAppEnvironmentId',:'ea','operationId',:'op','method','GET','path',:'path') input \gset
set local role service_role;
select amux.app_api_apig_manage('grant',:'admin',:'b',:'eb',:'req',:'env',:'input',:'sid',repeat('Q',95)||'=');
reset role;
select jsonb_build_object('kind','deploy','expectedRevision',amux.read_environment_snapshot(:'actor',:'a',:'ea')->>'revision',
 'idempotencyKey','apig','attemptId',gen_random_uuid(),'token','fixture','revision',repeat('a',40),
 'gitCommitSha',repeat('a',40),'sourcePin',jsonb_build_object('appId',:'a','appEnvironmentId',:'ea','branch','main',
 'bindingRevision',binding_revision::text,'repositoryId','gitea:internal:12','commitSha',repeat('a',40),'treeSha',repeat('d',40))) apig
 from amux.app_environments where id=:'ea' \gset
select format('select amux.begin_fc_release(%L,%L,%L,%L)',:'admin',:'a',:'ea',:'apig') admission \gset
savepoint denial;
update amux.app_environments set protected=true where id=:'ea';
select throws_ok(:'admission','PT409',null,'APIG cannot bypass protection');
rollback to denial;
insert into amux.app_environment_fc_state values (:'a',:'ea','123','cn-hangzhou','id','caller','stable');
select throws_ok(:'admission','PT409',null,'stable cannot downgrade for a gateway');
rollback to denial;
set local role service_role;
select lives_ok(:'admission','approved APIG app keeps B2 admission');
reset role;
select ok(exists(select from amux.app_environment_operations where environment_id=:'ea' and not snapshot ? 'fcRelease')
  and not exists(select from amux.fc_write_permits),'gateway path receives no C1 permit or marker');
rollback to gateway;

\i fixtures/app_fc_switch.psql
select pg_temp.sw(:'f3','alias',:'done3');
select pg_temp.sw(:'f3','verified',:'done3');
select pg_temp.sw(:'f3','finish',:'done3');

-- Preserve B1's serving deployment and the exclusive physical bindings, as
-- on an app deployed before C1. No FC versions or stable alias yet.
delete from amux.app_environment_fc_switches where environment_id=:'et';
delete from amux.app_environment_fc_versions where environment_id=:'et';
delete from amux.app_environment_fc_state where environment_id=:'et';
update amux.app_environment_bindings set evidence=evidence-'version'-'stableVersionId'
  where environment_id=:'et' and purpose='trigger';
savepoint legacy;
select lives_ok(format('select pg_temp.start(%L,%L,''upgrade'',repeat(''a'',40))',:'et',:'pin'),
  'normal release may begin with an existing LATEST deployment');
rollback to legacy;
select has_function('amux','fc_baseline',array['uuid','uuid','uuid','jsonb','text','jsonb'],'service checkpoint RPC');
select ok(not has_function_privilege('authenticated','amux.fc_baseline(uuid,uuid,uuid,jsonb,text,jsonb)','execute')
  and not has_function_privilege('anon','amux.fc_baseline(uuid,uuid,uuid,jsonb,text,jsonb)','execute'),'no client baseline');
select pg_temp.start(:'et',:'pin','upgrade',repeat('a',40)) f4 \gset
select pg_temp.upload(:'et',:'f4');
select jsonb_set(:'m','{artifact,locator}',to_jsonb('oss://sealed/app-releases/'||:'a'||'/'||
 (:'f4'::jsonb->>'attemptId')||'/'||repeat('9',64)||'/code.zip')) m4 \gset
select pg_temp.seal(:'f4',:'m4') rid4 \gset
select :'bound'::jsonb||:'rid4'::jsonb||jsonb_build_object('artifact',:'m4'::jsonb->'artifact',
 'publisherId',gen_random_uuid(),'entry',(:'done'::jsonb->'entry')||'{"mode":"adopt","versionId":null}') upgrade \gset
create function pg_temp.base(f jsonb,step text,body jsonb) returns jsonb language sql as $$
 select amux.fc_baseline('00000000-0000-0010-0000-000000000201',(f->>'appId')::uuid,(f->>'environmentId')::uuid,f,step,body)
$$;
set local role service_role;
select throws_ok(format('select pg_temp.c(%L,''claim'',%L)',:'f4',:'upgrade'),'PT409',null,'cannot skip baseline');
select throws_ok(format('select pg_temp.base(%L,''publish'',%L)',:'f4',jsonb_set(:'upgrade',path,bad)),
 'PT409',null,'reject mismatched '||path::text)
from (values ('{entry,triggerId}'::text[],'"other"'::jsonb),('{entry,minInstances}','1'),('{entry,checksum}','null'),
 ('{entry,config}','{}'),('{target,functionId}','"other"'),('{releaseId}','null'),
 ('{publisherId}',:'f4'::jsonb->'operationId')) bad(path,bad);
select is(amux.read_fc_mode(:'a',:'et'),'legacy','bad admission leaves legacy unchanged');
savepoint late_placement;
reset role;
insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
  values(:'env',:'a',:'ea','gateway.test');
select throws_ok(format('select pg_temp.base(%L,''publish'',%L)',:'f4',:'upgrade'),'PT409',null,
 'a newly placed sibling blocks C1 before the baseline cloud write');
rollback to late_placement;
savepoint missing_trigger;
reset role;
delete from amux.app_environment_bindings where environment_id=:'et' and purpose='trigger';
set local role service_role;
\if :{?fc_initial_upgrade}
select throws_ok(format('select pg_temp.base(%L,''publish'',%L)',:'f4',
  jsonb_set(:'upgrade','{entry,endpoint}','"https://other.cn-hangzhou-vpc.fcapp.run"')),
  'PT409',null,'wrong endpoint cannot bootstrap a trigger binding');
reset role;
select is((select count(*) from amux.app_environment_bindings where environment_id=:'et' and purpose='trigger'),
  0::bigint,'failed admission left no trigger binding');
savepoint conflict;
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,external_id)
  values(:'eb','trigger','123','cn-hangzhou','trigger:http-fixture','http-fixture');
set local role service_role;
select throws_ok(format('select pg_temp.base(%L,''publish'',%L)',:'f4',:'upgrade'),
  'PT409',null,'a different environment already owns the trigger');
rollback to conflict;
set local role service_role;
\else
select throws_ok(format('select pg_temp.base(%L,''publish'',%L)',:'f4',:'upgrade'),
  'PT409',null,'cannot repair a missing binding on a non-initial environment');
rollback to missing_trigger;
\endif
savepoint warm;
reset role;
update amux.app_environment_runtime set projection=projection||'{"start_spec":{"alwaysOn":true}}' where environment_id=:'et';
select jsonb_set(jsonb_set(:'upgrade','{entry,minInstances}','1'),'{policy,minInstances}','1') warm \gset
select jsonb_set(:'warm','{entry,versionId}','"44"') pinned \gset
select pg_temp.base(:'f4','publish',:'warm');
select pg_temp.base(:'f4','alias',:'pinned');
select throws_ok(format('select pg_temp.base(%L,''update'',%L)',:'f4',:'pinned'),'PT409',null,'warm trigger requires capacity');
select is(pg_temp.base(:'f4','scale',:'pinned')->>'phase','scale','capacity reservation');
select is(pg_temp.base(:'f4','update',:'pinned')->>'phase','update','trigger may follow capacity');
rollback to warm;
select is(pg_temp.base(:'f4','publish',:'upgrade'),'{"phase":"publish"}'::jsonb,'reserve old version once');
select throws_ok(format('select pg_temp.base(%L,''publish'',%L)',:'f4',:'upgrade'),'PT409',null,'no duplicate publication');
select is(amux.environment_release_status(:'u',:'a',:'et')->>'state','deploying','unknown publish holds B1');
select throws_ok(format('select pg_temp.c(%L,''latest'',%L)',:'f4',:'upgrade'),'PT409',null,'no early LATEST update');
select throws_ok(format('select pg_temp.sw(%L,''not_written'',%L)',:'f4',:'upgrade'),'PT409',null,'no early failure terminal');
select jsonb_set(:'upgrade','{entry,versionId}','"44"') old \gset
select throws_ok(format('select pg_temp.base(%L,''alias'',%L)',:'f4',jsonb_set(:'old',path,bad)),
 'PT409',null,'reject changed '||path::text)
from (values ('{entry,checksum}'::text[],'"123"'::jsonb),('{requestHash}',to_jsonb(repeat('a',64))),
 ('{publisherId}',to_jsonb(gen_random_uuid())),('{entry,versionId}','"0"')) bad(path,bad);
select is(pg_temp.base(:'f4','alias',:'old')->>'phase','alias','alias reserved');
select throws_ok(format('select pg_temp.base(%L,''verified'',%L)',:'f4',:'old'),'PT409',null,'cannot skip trigger');
select is(pg_temp.base(:'f4','update',:'old')->>'phase','update','trigger reserved');
select is(amux.read_fc_mode(:'a',:'et'),'adopting','unverified trigger is not stable');
select pg_temp.base(:'f4','verified',:'old') admitted \gset
select ok(:'admitted'::jsonb->>'envDeployedAt' is not null and jsonb_typeof(:'admitted'::jsonb->'variables')='array'
 and :'admitted'::jsonb->'fcCandidate'=(:'policy'::jsonb||jsonb_build_object('from','44','servingDeploymentId',:'f3'::jsonb->>'attemptId',
 'triggerId','http-fixture','endpoint','https://fixture.cn-hangzhou-vpc.fcapp.run')),'return original claim and pinned baseline');
select is(amux.read_fc_mode(:'a',:'et'),'stable','verified original trigger');
reset role;
select is((select count(*) from amux.app_environment_bindings where environment_id=:'et' and purpose='trigger'
 and is_exclusive and external_id='http-fixture' and resource_locator='trigger:http-fixture'
 and evidence->>'version'='stable' and evidence->>'stableVersionId'='44'),1::bigint,'one verified stable trigger');
set local role service_role;
select throws_ok(format('select pg_temp.base(%L,''verified'',%L)',:'f4',:'old'),'PT409',null,'no duplicate winner');
savepoint failed;
select lives_ok(format('select pg_temp.sw(%L,''not_written'',%L)',:'f4',:'upgrade'),'known candidate rejection after baseline');
select is(amux.read_fc_mode(:'a',:'et'),'stable','known failure preserves stable');
reset role;
select is(amux.fc_inventory(:'et')->>'serving','44','cleanup can identify the verified baseline after candidate rejection');
select pg_temp.start(:'et',:'pin','after_failure',repeat('a',40)) retry \gset
select pg_temp.upload(:'et',:'retry');
select jsonb_set(:'m','{artifact,locator}',to_jsonb('oss://sealed/app-releases/'||:'a'||'/'||
 (:'retry'::jsonb->>'attemptId')||'/'||repeat('9',64)||'/code.zip')) retry_m \gset
select pg_temp.seal(:'retry',:'retry_m') retry_rid \gset
select is(pg_temp.c(:'retry','claim',:'bound'::jsonb||:'retry_rid'::jsonb||jsonb_build_object('artifact',:'retry_m'::jsonb->'artifact'))
 #>>'{fcCandidate,from}','44','retry starts from the already pinned version');
rollback to failed;
select is(pg_temp.c(:'f4','latest',:'upgrade')->>'state','write','one candidate writer');
select is(pg_temp.c(:'f4','reserve',:'upgrade')->>'state','reserved','second publisher in original operation');
select is(pg_temp.c(:'f4','bound',:'upgrade'::jsonb||'{"versionId":"45"}')->>'state','bound','bind new version');
select is(pg_temp.c(:'f4','candidate',:'upgrade'::jsonb||jsonb_build_object('versionId','45','evidence',
 :'ev'::jsonb||jsonb_build_object('versionId','45','attemptId',:'f4'::jsonb->'attemptId')))->>'state','candidate','candidate verified');
select :'done3'::jsonb||jsonb_build_object('from','44','to','45','entry',(:'done3'::jsonb->'entry')||'{"versionId":"45"}') done4 \gset
select pg_temp.sw(:'f4','alias',:'done4');
select pg_temp.sw(:'f4','verified',:'done4');
select is(pg_temp.sw(:'f4','finish',:'done4')->>'to','45','B1 commits once');
reset role;
select is((select count(*) from amux.app_environment_operations where environment_id=:'et' and kind='adopt'),0::bigint,'no independent adoption operation');
select is((select status from amux.app_environment_fc_versions where operation_id=(:'upgrade'::jsonb->>'publisherId')::uuid
 and deployment_id=(:'f3'::jsonb->>'attemptId')::uuid and source='adopt'),'retained','baseline is not a deploy rollback candidate');
select is(amux.fc_inventory(:'et')->'versions',jsonb_build_object('44',:'upgrade'::jsonb->>'publisherId',
 '45',:'f4'::jsonb->>'operationId'),'GC sees both immutable publisher markers');
update amux.app_environment_fc_versions set status='deleted',deleted_at=clock_timestamp() where environment_id=:'et';
delete from amux.app_environment_fc_state where environment_id=:'et';
update amux.app_environments set lifecycle='purging',latest_attempt_id=null where id=:'et';
delete from amux.app_environment_operations where environment_id=:'et';
select is((select count(*) from amux.app_environment_fc_versions where environment_id=:'et'),0::bigint,
 'purge removes both histories through the B1 owner');
select * from finish();
rollback;
