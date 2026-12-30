begin;
select no_plan();
select has_function('amux','app_api_origin_secret',array['uuid','uuid','uuid','text','jsonb','bigint'],
 'atomic origin secret management');
select has_function('amux','app_api_origin_catalog',array['uuid','text','uuid','uuid','jsonb','uuid','jsonb'],
 'environment-aware catalog registration');
\i fixtures/app_api_b1_entrypoints.psql
\i fixtures/app_api_b1_joint.psql
\i fixtures/app_api_catalog.sql
\set name_a 'initial'
\set name_b 'initial'
\i fixtures/app_api_scoped_initial.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset
select ok(not has_function_privilege(r,f,'execute'),r||' denied '||f)
 from unnest(array['anon','authenticated']) r cross join unnest(array[
 'amux.app_api_origin_secret(uuid,uuid,uuid,text,jsonb,bigint)',
 'amux.app_api_origin_catalog(uuid,text,uuid,uuid,jsonb,uuid,jsonb)']) f;
create function pg_temp.candidate(c text,i uuid default gen_random_uuid()) returns jsonb language sql as $$
 select jsonb_build_object('id',i,'ciphertext',repeat(c,95)||'=')
$$;
insert into amux.app_environment_fc_state values(:'b',:'eb','123','cn-hangzhou','fn1','fn1','stable');
select throws_ok(format('select amux.app_api_origin_secret(%L,%L,%L,''ensure'',pg_temp.candidate(''A''),null)',
 :'b',:'eb',:'admin'),'PT409',null,'versioned environment cannot enroll');
delete from amux.app_environment_fc_state where environment_id=:'eb';
set local role service_role;
select is(amux.app_api_origin_secret(:'a',:'ea',null,'read',null,null),null::jsonb,'read cannot enroll');
select throws_ok(format('select amux.app_api_origin_secret(%L,%L,%L,''ensure'',pg_temp.candidate(''A''),null)',
 :'a',:'eb',:'admin'),'PT404',null,'cross-app substitution denied');
select throws_ok(format('select amux.app_api_origin_catalog(%L,''draft'',%L,%L,jsonb_build_object(''gatewayEnvironmentId'',''00000000-0000-0010-0000-000000000101''::text),%L,pg_temp.candidate(''A''))',
 :'admin',:'team',:'b',:'eb'),'PT422',null,'invalid registration rolled back');
select is(amux.app_api_origin_secret(:'b',:'eb',null,'read',null,null),null::jsonb,'no orphan on draft failure');
select pg_temp.catalog('draft',pg_temp.draft(0,'legacy')) legacy \gset
select pg_temp.catalog('publish',pg_temp.publish(:'legacy')) old_publication \gset
select throws_ok(format('select amux.app_api_origin_catalog(%L,''draft'',%L,%L,%L,%L,pg_temp.candidate(''B''))',
 :'admin',:'team',:'b',pg_temp.draft(0,'legacy')||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'eb'),
 'PT409',null,'legacy idempotency keys cannot reclassify a publication');
select amux.app_api_origin_catalog(:'admin','draft',:'team',:'b',
 pg_temp.draft(1,'register')||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'eb',pg_temp.candidate('B')) draft \gset
select ok(:'draft'::jsonb ? 'documentId' and position(repeat('B',95) in :'draft')=0,'no material in catalog');
select amux.app_api_origin_secret(:'b',:'eb',null,'read',null,null) registered \gset
select is(:'registered'::jsonb->>'kind','app_api_origin_key','draft registers even without grants');
select throws_ok(format('select amux.app_api_origin_secret(%L,%L,%L,''reset'',pg_temp.candidate(''W'',%L),1)',
 :'b',:'eb',:'writer',:'registered'::jsonb->>'id'),'PT403',null,'writer cannot reset');
select amux.app_api_origin_secret(:'a',:'ea',:'admin','ensure',pg_temp.candidate('A'),null) first_key \gset
select is(amux.app_api_origin_secret(:'a',:'ea',:'admin','ensure',pg_temp.candidate('C'),null),
 :'first_key'::jsonb,'competing candidate receives winner');
select amux.app_api_origin_secret(:'a',:'et',:'admin','ensure',pg_temp.candidate('D'),null) sibling \gset
select isnt(:'sibling'::jsonb->>'id',:'first_key'::jsonb->>'id','distinct environment identity');
select throws_ok(format('select amux.app_api_origin_secret(%L,%L,%L,''reset'',pg_temp.candidate(''E'',%L),1)',
 :'a',:'ea',:'admin',:'sibling'::jsonb->>'id'),'PT409',null,'cross-environment reset denied');
select amux.app_api_origin_secret(:'a',:'ea',:'admin','reset',
 pg_temp.candidate('E',(:'first_key'::jsonb->>'id')::uuid),1) rotated \gset
select is(:'rotated'::jsonb->>'credential_revision','2','rotation increments once');
select is(amux.app_api_origin_secret(:'a',:'ea',:'admin','reset',
 pg_temp.candidate('F',(:'first_key'::jsonb->>'id')::uuid),1),:'rotated'::jsonb,'retry reuses winner');
select throws_ok(format('select amux.app_api_origin_catalog(%L,''publish'',%L,%L,%L,null,null)',
 :'admin',:'team',:'b',pg_temp.publish(:'draft')),'PT409',null,'legacy publish cannot bypass registration');
select throws_ok(format('select pg_temp.catalog(''publish'',%L)',pg_temp.publish(:'draft')),
 'PT409',null,'direct confirmation path cannot publish a scoped draft');
select lives_ok(format('select amux.app_api_origin_catalog(%L,''publish'',%L,%L,%L,%L,null)',
 :'admin',:'team',:'b',pg_temp.publish(:'draft')||jsonb_build_object('gatewayEnvironmentId',:'env'::text),:'eb'),
 'scoped publish checks the environment administrator');
reset role;
select throws_ok(format('insert into amux.app_environment_fc_state values(%L,%L,''123'',''cn-hangzhou'',''fn1'',''fn1'',''adopting'')',
 :'a',:'ea'),'PT409',null,'registration blocks adoption before deployment');
delete from amux.app_environment_fc_state where environment_id=:'ea';
select throws_ok(format('update amux.app_secrets set ciphertext=''oops'' where app_environment_id=%L',:'ea'),
 '23514',null,'rotation guard rejects direct mutation');
update amux.app_environment_runtime set projection=projection||'{"fc_status":"not_deployed","fc_endpoint":null,"fc_function_name":null}' where environment_id=:'et';
select amux.environment_recycle(:'admin',:'a',:'et','delete','{}') receipt \gset
update amux.app_recycle_batches set deleted_at=now()-interval '720 hours',purge_after=now();
select amux.environment_purge('claim',jsonb_build_object('appId',:'a'::text)) j \gset
create function pg_temp.advance(j jsonb) returns void language plpgsql as $$
declare step text;
begin
 foreach step in array array['identity','database','objects','repository','verify'] loop
   if not (j->'steps' ? step) then
    perform amux.environment_purge('start',j||jsonb_build_object('step',step));
    perform amux.environment_purge('complete',j||jsonb_build_object('step',step));
   end if;
 end loop;
 perform amux.environment_purge('finish',j);
end $$;
select pg_temp.advance(:'j');
select is((select count(*) from amux.app_secrets where app_environment_id=:'et'),0::bigint,'purge removes key');
select is(amux.app_api_origin_secret(:'a',:'ea',null,'read',null,null),:'rotated'::jsonb,'sibling survives');
select ok(amux.app_api_b1_lock(:'a',:'ea'),'origin-only deployment requires the B1 fence');
select amux.begin_environment_release(:'admin',:'a',:'ea',jsonb_build_object('kind','deploy',
 'expectedRevision',s->>'revision','idempotencyKey',gen_random_uuid(),'attemptId',gen_random_uuid(),
 'token',gen_random_uuid(),'revision',repeat('a',40),'gitCommitSha',repeat('a',40),
 'sourcePin',jsonb_build_object('appId',:'a'::text,'appEnvironmentId',:'ea'::text,'branch','main',
  'bindingRevision',s->>'bindingRevision','repositoryId','github:12','commitSha',repeat('a',40),'treeSha',repeat('d',40)))) fence
 from amux.read_environment_snapshot('00000000-0000-0010-0000-000000000401',:'a',:'ea') s \gset
select ok(amux.app_api_b1_scope_allowed(:'a',:'ea','deploy',(:'fence'::jsonb->>'operationId')::uuid,null::text),
 'zero-grant deployment survives a second fence check');
select throws_ok(format('select amux.app_api_origin_secret(%L,%L,%L,''reset'',pg_temp.candidate(''F'',%L),2)',
 :'a',:'ea',:'admin',:'rotated'::jsonb->>'id'),'PT409',null,'in-flight deployment blocks rotation');
create function pg_temp.deploy_provider(fence jsonb) returns void language plpgsql as $$
declare
 admin_id constant uuid:='00000000-0000-0010-0000-000000000201';
 git constant text:=repeat('a',40);
 e amux.app_environments; fname text; attempt uuid; origin text; artifact jsonb; hash text;
 manifest jsonb; claim jsonb; material jsonb; pin jsonb;
begin
 select * into strict e from amux.app_environments where id=(fence->>'environmentId')::uuid;
 select snapshot->'sourcePin',attempt_id into strict pin,attempt
   from amux.app_environment_operations where id=(fence->>'operationId')::uuid;
 select coalesce(projection->>'fc_function_name',e.code) into strict fname
   from amux.app_environment_runtime where environment_id=e.id;
 artifact:=pg_temp.b1_joint_zip(e.app_id,e.id,attempt);
 hash:=split_part(artifact->>'digest',':',2);
 origin:='https://prod.cn-hangzhou-vpc.fcapp.run';
 manifest:=jsonb_build_object('source',pin,'buildInputDigest','sha256:'||hash,
    'migrationDigest','sha256:'||hash,'declarationDigest','sha256:'||hash,'configKeys','[]'::jsonb,
    'artifact',artifact);
  perform amux.environment_operation(admin_id,e.app_id,e.id,'upload',
    fence||jsonb_build_object('gitCommitSha',git,'archiveAttemptId',attempt));
  perform amux.environment_operation(admin_id,e.app_id,e.id,'uploaded',
    fence||jsonb_build_object('fc_function_name',fname,'fc_region','cn-hangzhou'));
  perform amux.seal_release(admin_id,e.app_id,e.id,fence,manifest,e.desired_config_ref);
  perform amux.pin_environment_address(e.id,'123','cn-hangzhou',fname,null,(fence->>'generation')::bigint);
  claim:=fence||jsonb_build_object('gitCommitSha',git,'revision',git,'requestHash',hash);
  perform amux.environment_operation(admin_id,e.app_id,e.id,'claim',claim||'{"b1Enabled":true}'::jsonb);
  material:=amux.app_api_b1_material((fence->>'operationId')::uuid);
  if material is null then raise exception 'missing B1 deployment credentials'; end if;
  perform amux.environment_operation(admin_id,e.app_id,e.id,'finish',claim||jsonb_build_object(
    'gateway',jsonb_build_object('identityDigest',material->>'identityDigest','releaseId',material->>'releaseId',
     'recovery',null,'receipt',jsonb_build_object('functionId','fc-'||e.code,'deployMarker',replace(attempt::text,'-',''),
      'artifactKind','fc-zip-checksum','artifactIdentity',artifact->>'crc64')),
    'status','succeeded','deployment',jsonb_build_object('runtime','zip','fc_endpoint',origin,
     'fc_status','live','git_commit_sha',git),
    'functionBinding',jsonb_build_object('name',fname,'id','fc-'||e.code,'triggerId','http-'||e.code,
     'account','123','region','cn-hangzhou')));
end $$;
select pg_temp.deploy_provider(:'fence');
select is((select m->'originSecret' from amux.app_api_b1_material((:'fence'::jsonb->>'operationId')::uuid) m),
 :'rotated'::jsonb,'provider deployment pins the selected revision before any grants');
select ok(exists(select from amux.app_api_b1_receipts r where operation_id=(:'fence'::jsonb->>'operationId')::uuid
 and position(repeat('E',95) in to_jsonb(r)::text)=0),'verified deployment stores a receipt without material');
select amux.app_api_origin_secret(:'a',:'ea',:'admin','reset',
 pg_temp.candidate('G',(:'rotated'::jsonb->>'id')::uuid),2) pending \gset
select amux.app_api_origin_secret(:'a',:'ea',:'admin','reset',
 pg_temp.candidate('H',(:'rotated'::jsonb->>'id')::uuid),3) retry \gset
select is(amux.app_api_b1_material((:'fence'::jsonb->>'operationId')::uuid)->'originSecret',
 :'rotated'::jsonb,'consecutive resets never displace the serving credential');
select ok(not (:'retry'::jsonb ? 'previous_origin_ciphertext'),'reset response excludes serving ciphertext');
select pg_temp.b1_joint_finish(pg_temp.b1_joint_start(:'ea'));
select is(amux.app_api_origin_secret(:'a',:'ea',null,'read',null,null),:'retry'::jsonb,
 'ordinary undeploy keeps the provider credential');
select * from finish();
rollback;
