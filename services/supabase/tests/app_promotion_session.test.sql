begin;
select no_plan();
select ok(not has_function_privilege('authenticated','amux.app_promotion_session(text,jsonb)','execute')
 and not has_function_privilege('anon','amux.app_promotion_session(text,jsonb)','execute')
 and has_function_privilege('service_role','amux.app_promotion_session(text,jsonb)','execute'),'service only');
\i fixtures/app_promotion.psql
select gen_random_uuid() daemon,gen_random_uuid() bot,gen_random_uuid() sid,gen_random_uuid() sid2 \gset
insert into auth.users(id,email,aud,role,instance_id) values
 (:'daemon','c2@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values(:'bot',:'team','agent',:'daemon','Agent');
\set owner '00000000-0000-0010-0000-000000000401'
insert into amux.agents(id,owner_member_id,status,device_id,visibility,use_policy)
 values(:'bot',:'owner','active','device','team','restricted');
insert into amux.agent_member_access(agent_id,member_id,permission_level,granted_by_member_id)
 values(:'bot',:'reviewer','prompt',:'owner');
\i fixtures/app_promotion_release.psql
savepoint writer;
update amux.app_environment_permissions set level='write' where app_environment_id=:'ea' and member_id=:'reviewer';
select amux.app_change_request('submit',:'submit') req \gset
select :'base'::jsonb||jsonb_build_object('requestId',:'req'::jsonb->>'id') ref \gset
select amux.app_change_request('pin',:'ref'::jsonb||jsonb_build_object('targetSha',repeat('a',40)));
select amux.app_change_request('attach',:'ref'::jsonb||jsonb_build_object('forgeProof',jsonb_build_object(
 'requestId',:'req'::jsonb->>'id','repositoryId','github:12','sourceBranch','main','targetBranch','main',
 'sourceSha',repeat('a',40),'targetSha',repeat('a',40),'expectedTreeSha',repeat('d',40),
 'prNumber',null,'mergeSha',null,'state','contained')));
insert into amux.sessions(id,team_id,created_by_actor_id,primary_agent_id,mode,title,app_id)
 values(:'sid',:'team',:'owner',:'bot','solo','Direct',:'a');
insert into amux.session_participants(session_id,actor_id) values(:'sid',:'owner'),(:'sid',:'bot');
savepoint other;
insert into amux.sessions(id,team_id,created_by_actor_id,primary_agent_id,mode,title,app_id)
 values(:'sid2',:'team',:'reviewer',:'bot','solo','Writer',:'a');
insert into amux.session_participants(session_id,actor_id) values(:'sid2',:'reviewer'),(:'sid2',:'bot');
select :'ref'::jsonb||jsonb_build_object('userId',:'reader','agentId',:'bot','sessionId',:'sid2',
 'deviceId','device','hostGenerationId','host','executionId',gen_random_uuid()) as writer_issue \gset
select is(amux.app_promotion_session('issue',:'writer_issue')->>'authority','publisher','direct environment writer publishes');
update amux.app_environment_permissions set level='read' where app_environment_id=:'ea' and member_id=:'reviewer';
select throws_ok(format('select amux.app_promotion_session(''verify'',%L)',:'writer_issue'::jsonb||
 jsonb_build_object('userId',:'daemon')),'PT403',null,'lost target write invalidates execution');
rollback to other;
select amux.app_promotion_session('issue',:'ref'::jsonb||jsonb_build_object('agentId',:'bot','sessionId',:'sid',
 'deviceId','device','hostGenerationId','host','executionId',gen_random_uuid())) direct_grant \gset
select is(:'direct_grant'::jsonb->>'authority','publisher','direct admin');
select is(:'direct_grant'::jsonb->>'access','owner','agent owner');
savepoint started;
update amux.app_change_executions set identity_only=false;
select throws_ok(format('select amux.app_change_request(''decide'',%L)',:'ref'::jsonb||'{"decision":"cancel"}'),
 'PT409','already_decided','real execution still needs recovery');
rollback to started;
select is(amux.app_change_request('decide',:'ref'::jsonb||'{"decision":"cancel"}')->>'state','cancelled',
 'identity-only grant never blocks withdrawal');
select ok(not exists(select from amux.app_change_executions where ended_at is null),'cancel closes active grant');
rollback to writer;
select amux.app_change_request('policy',:'base'::jsonb||:'policy'::jsonb);
select amux.app_change_request('submit',:'submit') req \gset
select :'base'::jsonb||jsonb_build_object('requestId',:'req'::jsonb->>'id') ref \gset
select amux.app_change_request('pin',:'ref'::jsonb||jsonb_build_object('targetSha',repeat('a',40)));
select amux.app_change_request('attach',:'ref'::jsonb||jsonb_build_object('forgeProof',jsonb_build_object(
 'requestId',:'req'::jsonb->>'id','repositoryId','github:12','sourceBranch','main','targetBranch','main',
 'sourceSha',repeat('a',40),'targetSha',repeat('a',40),'expectedTreeSha',repeat('d',40),
 'prNumber',null,'mergeSha',null,'state','contained')));
insert into amux.sessions(id,team_id,created_by_actor_id,primary_agent_id,mode,title,app_id)
 select id,:'team',:'reviewer',:'bot','solo','Promotion',:'a' from unnest(array[:'sid'::uuid,:'sid2'::uuid]) id;
insert into amux.session_participants(session_id,actor_id)
 select s,a from unnest(array[:'sid'::uuid,:'sid2'::uuid]) s cross join unnest(array[:'reviewer'::uuid,:'bot'::uuid]) a;
select :'ref'::jsonb||jsonb_build_object('userId',:'reader','agentId',:'bot','sessionId',:'sid',
 'deviceId','device','hostGenerationId','host','executionId',gen_random_uuid()) issue \gset
select throws_ok(format('select amux.app_promotion_session(''issue'',%L)',:'issue'),'PT409',null,'pending');
select amux.app_change_request('decide',:'ref'::jsonb||jsonb_build_object('userId',:'reader','decision','approve'));
set local role service_role;
select amux.app_promotion_session('issue',:'issue') grant1 \gset
select :'issue'::jsonb||jsonb_build_object('userId',:'daemon') verify \gset
select is(amux.app_promotion_session('verify',:'verify'),:'grant1'::jsonb,'exact assignment');
reset role;
select is(:'grant1'::jsonb#>>'{assignment,userId}',:'reader','delegating human');
select throws_ok(format('select amux.app_promotion_session(''verify'',%L)',:'issue'),'PT403',null,'human cannot impersonate daemon');
select throws_ok(format('select amux.app_promotion_session(''verify'',%L)',:'verify'::jsonb||'{"hostGenerationId":"bad"}'),'PT403',null,'host mismatch');
select throws_ok(format('insert into amux.app_environment_work_sessions values (%L,%L,%L,''github:12'',''main'',1)',
 :'sid',:'a',:'ea'),'23505','promotion_session','cannot convert to work session');
select throws_ok(format('select amux.app_promotion_session(''revoke'',%L)',:'verify'),'PT403',null,'daemon cannot revoke');
select is(:'grant1'::jsonb->>'access','prompt','reviewer uses explicit share');
savepoint drift;
delete from amux.agent_member_access where agent_id=:'bot' and member_id=:'reviewer';
select throws_ok(format('select amux.app_promotion_session(''verify'',%L)',:'verify'),'PT403',null,'lost share');
rollback to drift;
update amux.app_change_executions set started_at=now()-interval '61 seconds',expires_at=now()-interval '1 second';
select throws_ok(format('select amux.app_promotion_session(''verify'',%L)',:'verify'),'PT403','expired','expired delegation');
select is(amux.app_promotion_session('issue',:'issue'::jsonb||jsonb_build_object('executionId',gen_random_uuid()))
 #>>'{assignment,generation}','2','expired session renewed under new generation');
rollback to drift;
update amux.app_change_requests set expires_at=now()-interval '1 second';
select throws_ok(format('select amux.app_promotion_session(''verify'',%L)',:'verify'),'PT403','expired','expired approval');
rollback to drift;
update amux.sessions set archived_at=now() where id=:'sid';
select throws_ok(format('select amux.app_promotion_session(''verify'',%L)',:'verify'),'PT403',null,'archived');
rollback to drift;
update amux.agents set status='disabled' where id=:'bot';
select throws_ok(format('select amux.app_promotion_session(''verify'',%L)',:'verify'),'PT409','request_stale','disabled agent bumps the binding');
rollback to drift;
update amux.app_environments set binding_revision=binding_revision+1 where id=:'ea';
select throws_ok(format('select amux.app_promotion_session(''verify'',%L)',:'verify'),'PT409',null,'target changed');
rollback to drift;
delete from amux.session_participants where session_id=:'sid' and actor_id=:'reviewer';
select throws_ok(format('select amux.app_promotion_session(''verify'',%L)',:'verify'),'PT403',null,'missing participant');
rollback to drift;
select :'issue'::jsonb||jsonb_build_object('sessionId',:'sid2','executionId',gen_random_uuid()) replacement \gset
select is(amux.app_promotion_session('issue',:'replacement')#>>'{assignment,attempt}','2','replace');
select throws_ok(format('select amux.app_promotion_session(''verify'',%L)',:'verify'),'PT403',null,'old revoked');
select is(amux.app_promotion_session('revoke',:'replacement'),'{"revoked":true}'::jsonb,'revoke');
select ok(not exists(select from amux.app_change_executions where ended_at is null or expires_at-started_at>interval '60 seconds'),'bounded');
select is((select state from amux.app_change_requests where id=(:'req'::jsonb->>'id')::uuid),'ready','never deploy');
select * from finish();
rollback;
