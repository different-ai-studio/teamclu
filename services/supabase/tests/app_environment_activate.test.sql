-- a1_activate
begin;
select plan(107);
\set org '00000000-0000-0000-00a1-000000000001'
\set team '00000000-0000-0000-00a1-000000000002'
\set creator '00000000-0000-0000-00a1-000000000003'
\set actor '00000000-0000-0000-00a1-000000000004'
\set a '00000000-0000-0000-00a1-000000000005'
\set b '00000000-0000-0000-00a1-000000000006'
insert into public.orgs(id,name) values (:'org','Identity');
insert into auth.users(id,email,aud,role,instance_id)
values (:'creator','a1@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.teams(id,slug,name,oid) values (:'team','a1-identity','A1',:'org');
insert into amux.actors(id,team_id,actor_type,user_id,display_name)
values (:'actor',:'team','member',:'creator','A1');
insert into amux.members(id,status) values (:'actor','active');
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,visibility) values
(:'a',:'team',:'actor','A','a1-a','static_web',:'org','personal'),
(:'b',:'team',:'actor','B','a1-b','static_web',:'org','personal');
update amux.apps set provision_status='ready',fc_status='deploy_error' where id in (:'a',:'b');
select $plan$
{
  "disposition":"ready","group":"G3","branch":"master","warnings":["update_failed","not_rebuildable"],
  "current":{"auth":"platform","variablesRevision":"draft"},
  "historical":{"id":"receipt-1","revision":{"kind":"git","value":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
    "config":{"auth":"none","variablesRevision":null},"recovery":"retained_instance"},
  "servingId":"receipt-1","attemptId":"receipt-2","attemptResult":"failed",
  "resources":[{"kind":"function","id":"fn-1","account":"old","region":"cn"},
    {"kind":"storage","id":"shared","account":"old","region":"cn","prefix":"apps/a/"}]
}$plan$::jsonb as p \gset
select amux.stage_app_environment(:'a',amux.app_environment_source_revision(:'a'),:'p') as eid \gset
-- End race fixture
select amux.app_environment_source_revision(:'a') as rev,
  amux.app_environment_audit(:'a')->>'targetRevision' as target,
  amux.app_environment_api_evidence(:'a')->>'revision' as api \gset
select format('select amux.activate_app_environment(%L,%L,0,%L,%L,%L,''dev'',''run1'')',
  :'a',:'rev',:'target',:'api',:'eid') as activate \gset
select ok(not has_function_privilege('authenticated','amux.activate_app_environment(uuid,text,bigint,text,text,uuid,text,text)','execute')
  and not has_function_privilege('anon','amux.revert_app_environment(uuid,text,bigint,text,text,uuid,text,text)','execute')
  and not has_function_privilege('authenticated','amux.app_environment_cutover(uuid)','execute'),'private cutover RPCs');
select ok(not has_table_privilege('service_role','amux.app_environment_cutovers','update,insert,delete'),'no receipt forgery');
select is(amux.app_environment_cutover(:'a'),null::jsonb,'no prior result');
select throws_ok(replace(:'activate',:'api',repeat('0',64)),'P0001','api_revision_changed','stale API proof');
select throws_ok(replace(:'activate',:'eid',:'b'),'55000','cutover_mismatch','wrong initial ID');
select throws_ok(replace(:'activate',',0,',',1,'),'55000','cutover_mismatch','wrong generation');
select throws_ok(replace(:'activate',quote_literal(:'rev'),'null'),'55000','cutover_mismatch','null revision');
savepoint drift;
insert into amux.sessions(team_id,created_by_actor_id,mode,title) values(:'team',:'actor','collab','Before cutover') returning id sid \gset
insert into amux.app_agent_sessions(app_id,session_id,agent_actor_id,enabled,server_actions_enabled,created_by_user_id)
 values(:'a',:'sid',:'actor',true,true,:'creator');
select action->>'id' aid from amux.post_app_server_action(:'a','sample','{}','before') \gset
insert into amux.app_cron_jobs(app_id,name,schedule_expr,next_run_at,body,headers)
 values(:'a','job','* * * * *',now(),'private_payload','{"Authorization":"private_header"}') returning id as job \gset
insert into amux.app_cron_runs(app_id,job_id,status) values(:'a',:'job','success');
select amux.app_environment_source_revision(:'a') as static_rev \gset
select ok(amux.app_environment_inventory(:'a')::text !~ 'private_payload|private_header','no Cron secrets in inventory');
select amux.stage_app_environment(:'a',:'static_rev',:'p');
select amux.app_environment_audit(:'a')->>'targetRevision' as static_target,amux.app_environment_api_evidence(:'a')->>'revision' as cron_api \gset
update amux.app_cron_jobs set last_run_at=now(),next_run_at=now()+interval '1 minute',updated_at=clock_timestamp() where id=:'job';
select is(amux.app_environment_source_revision(:'a'),:'static_rev','real claim during shadow preserves config');
select lives_ok(format('select amux.activate_app_environment(%L,%L,0,%L,%L,%L,''dev'',''cron'')',
 :'a',:'static_rev',:'static_target',:'cron_api',:'eid'),'switch after scheduler claim');
select ok((select environment_id=:'eid' from amux.app_cron_jobs where id=:'job')
 and (select environment_id=:'eid' from amux.app_agent_sessions where app_id=:'a'),'activation pins existing services');
select amux.app_environment_audit(:'a')->>'targetRevision' as cron_active \gset
select format('select amux.revert_app_environment(%L,%L,1,%L,%L,%L,''dev'',''cron'')',
 :'a',:'static_rev',:'cron_active',:'cron_api',:'eid') as cron_revert \gset
savepoint running;
select lives_ok(:'cron_revert','revert eligible before execution');
select ok(amux.get_app_server_action(:'a',:'aid') is not null,'revert restores historical action lookup');
select is((select outcome from amux.post_app_server_action(:'a','sample','{}','before')),'duplicate','revert retains deduplication');
select is((select action->>'session_id' from amux.post_app_server_action(:'a','sample','{}','after')),:'sid','revert retains original session');
select ok((select environment_id is null from amux.app_cron_jobs where id=:'job')
 and (select environment_id is null from amux.app_cron_runs where job_id=:'job'),'revert restores legacy scheduling and run ownership');
rollback to running;
update amux.app_cron_jobs set last_run_at=clock_timestamp(),next_run_at=now()+interval '2 minutes',updated_at=clock_timestamp() where id=:'job';
select throws_ok(:'cron_revert','55000','cutover_mismatch','claim alone blocks revert');
insert into amux.app_cron_runs(app_id,job_id,status) values(:'a',:'job','success');
update amux.apps set storage_counted_at=clock_timestamp(),storage_bytes=123 where id=:'a';
select is(amux.app_environment_source_revision(:'a'),:'static_rev','active resume tolerates execution and metering');
select is(amux.app_environment_api_evidence(:'a')->>'revision',:'cron_api','resume matches API component');
select is(amux.app_environment_audit(:'a')->>'targetRevision',:'cron_active','resume matches active receipt');
rollback to running;
insert into amux.app_cron_runs(app_id,job_id,status) values(:'a',:'job','success');
select throws_ok(:'cron_revert','55000','cutover_mismatch','run alone blocks revert');
rollback to running;
update amux.apps set storage_counted_at=clock_timestamp() where id=:'a';
select throws_ok(:'cron_revert','55000','cutover_mismatch','meter alone blocks revert');
rollback to running;
update amux.app_cron_jobs set body='changed' where id=:'job';
select isnt(amux.app_environment_source_revision(:'a'),:'static_rev','body changes without timestamp detected');
rollback to drift;
update amux.members set status='disabled' where id=:'actor';
select throws_ok(:'activate','55000','cutover_mismatch','membership drift');
rollback to drift;
update amux.app_environment_bindings set subpath='changed' where environment_id=:'eid' and purpose='storage';
select throws_ok(:'activate','55000','cutover_mismatch','target drift');
rollback to drift;
update amux.apps set deploy_token='late' where id=:'a';
select throws_ok(:'activate','55000','cutover_busy','unreleased legacy token');
rollback to drift;
insert into amux.app_api_confirmations(team_id,environment_id,app_id,agent_user_id,agent_actor_id,
 reviewer_user_id,reviewer_actor_id,action,key,payload_hash,input,preview,digest,expires_at)
values(:'team',gen_random_uuid(),:'b',gen_random_uuid(),gen_random_uuid(),:'creator',:'actor',
 'grant','k','x','{}',jsonb_build_object('callerAppId',:'a'::text),'x',clock_timestamp()+interval '1 minute');
select throws_ok(:'activate','55000','cutover_busy','caller approval held by another app');
update amux.app_api_confirmations set preview=jsonb_build_object('targetAppId',:'a'::text) where app_id=:'b';
select throws_ok(:'activate','55000','cutover_busy','provider approval held by another app');
update amux.app_api_confirmations set expires_at=now()-interval '1 minute' where app_id=:'b';
select amux.stage_app_environment(:'a',amux.app_environment_source_revision(:'a'),:'p');
select is(amux.activate_app_environment(:'a',amux.app_environment_source_revision(:'a'),0,
  amux.app_environment_audit(:'a')->>'targetRevision',amux.app_environment_api_evidence(:'a')->>'revision',
  :'eid','dev','run_expired'),1::bigint,'expired approval no longer blocks fresh verification');
rollback to drift;
create function pg_temp.interrupt_activation() returns trigger language plpgsql as $$
begin raise exception 'interrupted'; end $$;
create trigger interruption after insert on amux.app_environment_cutovers for each row execute function pg_temp.interrupt_activation();
select throws_ok(:'activate','P0001','interrupted','interrupted before commit');
select is(amux.app_environment_audit(:'a')->>'targetRevision',:'target','no partial switch');
rollback to drift;
set local role service_role;
select is(amux.activate_app_environment(:'a',:'rev',0,:'target',:'api',:'eid','dev','run1'),1::bigint,'activate');
select amux.app_environment_audit(:'a')->>'targetRevision' as active \gset
select ok(amux.app_environment_cutover(:'a') @> jsonb_build_object('phase','active','runId','run1','deployment','dev',
  'generation',1,'initialId',:'eid'::uuid,'appId',:'a'::uuid,'sourceRevision',:'rev'::text,'targetRevision',:'target'::text,
  'resultRevision',:'active'::text,'apiRevision',:'api'::text),'lost response recovered from durable receipt');
select is(amux.app_environment_source_revision(:'a'),:'rev','old projection intact');
select ok(amux.app_environment_audit(:'a') @> '{"generation":1,"cutover":1,"bindingRevision":0,"phase":"active",
 "servingId":"receipt-1","attemptId":"receipt-2","configValid":true}'::jsonb,'keeps old instance and failed attempt');
select throws_ok(:'activate','55000','cutover_mismatch','never replay activation');
select throws_ok(format('update amux.apps set fc_status=''live'' where id=%L',:'a'),'55000','stale_environment_operation','late legacy callback rejected');
select format('select amux.revert_app_environment(%L,%L,1,%L,%L,%L,''dev'',''run1'')',
  :'a',:'rev',:'active',:'api',:'eid') as revert \gset
select throws_ok(replace(:'revert','run1','run2'),'55000','cutover_mismatch','different run');
select throws_ok(replace(:'revert','dev','prod'),'55000','cutover_mismatch','different deployment');
savepoint changed;
update amux.apps set multi_environment_enabled_at=clock_timestamp() where id=:'a';
select throws_ok(:'revert','55000','cutover_mismatch','multi enabled');
select throws_ok(format('update amux.apps set multi_environment_enabled_at=null where id=%L',:'a'),'55000','multi_environment_irreversible','cannot erase compatibility history');
rollback to changed;
select amux.insert_app_environment(:'a','second',null) as extra \gset
delete from amux.app_environments where id=:'extra';
select throws_ok(:'revert','55000','cutover_mismatch','removing second environment never restores eligibility');
rollback to changed;
select amux.reserve_environment_deploy(:'a',:'eid',null,'new',gen_random_uuid(),'deploy_error');
select throws_ok(:'revert','55000','cutover_busy','deployment in progress');
select ok(amux.cancel_app_deploy_preflight(:'a','new'),'deployment cancelled');
select throws_ok(:'revert','55000','cutover_mismatch','cancelled deployment still invalidates revert');
rollback to changed;
update amux.apps set name='changed' where id=:'a';
select throws_ok(:'revert','55000','cutover_mismatch','projection drift outside original inventory');
rollback to changed;
insert into amux.app_lifecycle_operations(app_id,kind,status) values(:'a','delete','succeeded');
select throws_ok(:'revert','55000','cutover_mismatch','completed new operation');
rollback to changed;
reset role;
insert into amux.app_copy_jobs(user_id,source_app_id,source_type,target_team_id,target_org_id,target_actor_id,target_slug,name,idempotency_key,status)
 values(:'creator',:'a','static_web',:'team',:'org',:'actor','copied','copy','cpy','succeeded');
select throws_ok(:'revert','55000','cutover_mismatch','even finished Copy prevents recovery');
rollback to changed;
reset role;
insert into amux.app_api_confirmations(team_id,environment_id,app_id,agent_user_id,agent_actor_id,
 reviewer_user_id,reviewer_actor_id,action,key,payload_hash,input,preview,digest,expires_at,status,decided_at)
values(:'team',gen_random_uuid(),:'b',gen_random_uuid(),gen_random_uuid(),:'creator',:'actor',
 'grant','rejected','x','{}',jsonb_build_object('callerAppId',:'a'::text),'x',clock_timestamp()+interval '1 minute','rejected',clock_timestamp());
select amux.app_environment_cutover(:'a') as receipt \gset
select throws_ok(:'revert','55000','cutover_mismatch','completed Stage 2C confirmation prevents revert');
select ok(amux.app_environment_cutover(:'a')=:'receipt'::jsonb
  and amux.app_environment_audit(:'a')->>'generation'='1','failed revert preserves generation and receipt');
rollback to changed;

select format('select amux.freeze_environment_writes(%L,''dev'',''run1'',%L,1)',:'a',:'eid') as freeze \gset
select ok(not has_function_privilege('authenticated','amux.freeze_environment_writes(uuid,text,text,uuid,bigint)','execute')
  and not has_function_privilege('anon','amux.freeze_environment_writes(uuid,text,text,uuid,bigint)','execute'),'private freeze');
select throws_ok(replace(:'freeze','run1','run2'),'55000','cutover_mismatch','wrong freeze run');
select throws_ok(replace(:'freeze','dev','prod'),'55000','cutover_mismatch','wrong freeze deployment');
select throws_ok(replace(:'freeze',:'eid',:'b'),'55000','cutover_mismatch','wrong freeze identity');
select throws_ok(replace(:'freeze',',1)',',2)'),'55000','cutover_mismatch','wrong receipt generation');
select is(amux.app_environment_cutover(:'a')->'frozen','false'::jsonb,'still writable');
select lives_ok(:'freeze','freeze even before drift');
select throws_ok(:'revert','55000','environment_writes_frozen','revert cannot undo freeze');
rollback to changed;

insert into amux.app_lifecycle_operations(app_id,kind,status) values(:'a','undeploy','pending')
  returning id as op,generation as op_generation \gset
select format('select amux.assert_environment_fence(%L,%L,%L,%L)',:'a',:'eid',:'op',:'op_generation') as guard \gset
select lives_ok(:'guard','admitted worker can check before provider call');
select amux.freeze_environment_writes(:'a','dev','run1',:'eid',1);
select throws_ok(:'guard','55000','environment_writes_frozen','previously admitted worker cannot enter provider');
rollback to changed;

reset role;
insert into amux.app_cron_jobs(app_id,name,schedule_expr,next_run_at) values(:'a','job','* * * * *',now());
insert into amux.app_lifecycle_operations(app_id,kind,status) values(:'a','delete','succeeded');
set local role service_role;
select amux.app_environment_audit(:'a') as drifted \gset
select lives_ok(:'freeze','freeze despite operation and source drift');
select lives_ok(:'freeze','repeat same freeze');
select is(amux.app_environment_cutover(:'a'),:'receipt'::jsonb||'{"frozen":true}'::jsonb,'frozen keeps original evidence');
select ok(amux.app_environment_audit(:'a')=:'drifted'::jsonb
  and amux.read_app_environment_resources(:'a',:'eid')->>'environmentId'=:'eid','readable healthy route');
select throws_ok(format('update amux.apps set default_work_environment_id=null where id=%L',:'a'),
 '55000','environment_writes_frozen','no default bypass');
select throws_ok(format('update amux.app_environment_migrations set phase=''shadow'' where app_id=%L',:'a'),
 '55000','environment_writes_frozen','no direct phase bypass');
select throws_ok(format('update amux.app_environment_bindings set generation=3 where environment_id=%L',:'eid'),
 '55000','environment_writes_frozen','binding protected');
select throws_ok(format('select amux.begin_app_lifecycle(%L,''undeploy'')',:'a'),
 '55000','environment_writes_frozen','no new lifecycle');
reset role;
select throws_ok(format('insert into amux.app_env_vars(app_id,key,value) values(%L,''SETTING'',''v'')',:'a'),
 '55000','environment_writes_frozen','configuration protected');
select throws_ok(format('update amux.app_cron_jobs set enabled=false where app_id=%L',:'a'),
 '55000','environment_writes_frozen','schedule protected');
select lives_ok(format('update amux.app_cron_jobs set last_run_at=now(),next_run_at=now()+interval ''1 minute'' where app_id=%L',:'a'),
 'existing Cron execution continues');
select throws_ok(format($q$insert into amux.app_api_confirmations(team_id,environment_id,app_id,agent_user_id,agent_actor_id,
 reviewer_user_id,reviewer_actor_id,action,key,payload_hash,input,preview,digest,expires_at)
values(%L,gen_random_uuid(),%L,gen_random_uuid(),gen_random_uuid(),%L,%L,'grant','k','x','{}',
 jsonb_build_object('callerAppId',%L::text),'x',clock_timestamp()+interval '1 minute')$q$,:'team',:'b',:'creator',:'actor',:'a'),
 '55000','environment_writes_frozen','API peer cannot authorize frozen caller');
select lives_ok(format('update amux.apps set name=''independent'' where id=%L',:'b'),'other apps unaffected');
rollback to changed;
-- A freeze on A must not roll back an identity revocation on A and B.
reset role;
\set grantee '00000000-0000-0000-00a1-000000000011'
\set grantor '00000000-0000-0000-00a1-000000000012'
\set recipient '00000000-0000-0000-00a1-000000000013'
\set giver '00000000-0000-0000-00a1-000000000014'
\set native '00000000-0000-0000-00a1-000000000015'
insert into auth.users(id,email,aud,role,instance_id)
select id,id::text||'@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000'
  from unnest(array[:'recipient',:'giver',:'native']::uuid[]) id;
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values
 (:'grantee',:'team','member',:'recipient','recipient'),(:'grantor',:'team','member',:'giver','giver');
insert into amux.members(id,status) values (:'grantee','active'),(:'grantor','active');
insert into amux.app_member_access(app_id,member_id,permission_level,granted_by_member_id)
 values(:'a',:'grantee','read',:'grantor'),(:'b',:'grantee','admin',:'grantor');
insert into amux.app_grants(app_id,principal_user_id,level,granted_by_user_id)
 values(:'a',:'native','read',:'giver'),(:'b',:'native','read',:'giver');
insert into amux.app_cron_jobs(app_id,name,schedule_expr,created_by_member_id)
 values(:'a','job','* * * * *',:'grantor');
insert into amux.app_env_vars(app_id,key,value,updated_by_member_id) values(:'a','TEST_SETTING','v',:'grantor');
select amux.freeze_environment_writes(:'a','dev','run1',:'eid',1);
select lives_ok(format('update amux.app_member_access set permission_level=''read'' where app_id=%L',:'b'),
 'downgrade B while A frozen');
select is((select level from amux.app_grants where app_id=:'b' and legacy_member_id=:'grantee'),'read','B grant downgraded');
savepoint projection;
delete from amux.app_grants where app_id=:'b' and legacy_member_id=:'grantee';
insert into amux.app_grants(app_id,principal_user_id,level) values(:'b',:'recipient','read');
update amux.app_member_access set permission_level='admin' where app_id=:'b';
select is((select level from amux.app_grants where app_id=:'b' and principal_user_id=:'recipient' and source='native'),'read','native wins');
rollback to projection;
select throws_ok(format('update amux.actors set user_id=%L where id=%L',:'native',:'grantee'),
 '55000','environment_writes_frozen','identity transfer cannot confer new access');
select lives_ok(format('update amux.actors set user_id=null where id=%L',:'grantee'),'unlink shared grantee');
select ok(not exists(select from amux.app_grants where legacy_member_id=:'grantee'),'unlink revokes both projections');
rollback to projection;
select amux.app_environment_cutover(:'a') as stopped \gset
select throws_ok(format('delete from amux.app_member_access where app_id=%L',:'a'),
 '55000','environment_writes_frozen','direct member revocation is not a cascade');
select throws_ok(format('update amux.app_member_access set granted_by_member_id=null where app_id=%L',:'a'),
 '55000','environment_writes_frozen','cannot clear a live grantor');
select throws_ok(format('update amux.app_member_access set granted_by_member_id=null,permission_level=''admin'' where app_id=%L',:'a'),
 '55000','environment_writes_frozen','cannot enlarge a legacy grant');
select throws_ok(format('delete from amux.app_grants where app_id=%L',:'a'),
 '55000','environment_writes_frozen','direct grant revocation is not a cascade');
select throws_ok(format('insert into amux.app_grants(app_id,principal_user_id,level) values(%L,%L,''admin'')',:'a',:'creator'),
 '55000','environment_writes_frozen','new grant denied');
select throws_ok(format('update amux.app_grants set principal_user_id=%L where app_id=%L and source=''native''',:'creator',:'a'),
 '55000','environment_writes_frozen','cannot transfer a principal');
select throws_ok(format('update amux.app_grants set granted_by_user_id=null,level=''admin'' where app_id=%L',:'a'),
 '55000','environment_writes_frozen','cannot enlarge a native grant');
select throws_ok(format('update amux.app_grants set granted_by_user_id=null where app_id=%L',:'a'),
 '55000','environment_writes_frozen','cannot clear a live platform grantor');
savepoint identities;
select lives_ok(format('delete from amux.actors where id=%L',:'grantee'),'remove shared grantee');
select ok(not exists(select from amux.app_member_access where member_id=:'grantee')
  and not exists(select from amux.app_grants where principal_user_id=:'recipient'),'both apps lose legacy and projected grants');
rollback to identities;
select lives_ok(format('delete from auth.users where id=%L',:'recipient'),'delete linked auth identity');
select ok(not exists(select from amux.app_grants where principal_user_id=:'recipient'),'linked grants revoked for both apps');
rollback to identities;
select lives_ok(format('delete from auth.users where id=%L',:'native'),'delete native auth identity');
select ok(not exists(select from amux.app_grants where principal_user_id=:'native'),'native grants revoked for both apps');
select lives_ok(format('delete from amux.actors where id=%L',:'grantor'),'remove shared granting actor');
select is((select count(*) from amux.app_member_access where member_id=:'grantee'
  and granted_by_member_id is null and permission_level='read'),2::bigint,'clear grantor only on both legacy rows');
select is((select count(*) from amux.app_grants where principal_user_id=:'recipient'
  and granted_by_user_id is null and level='read'),2::bigint,'clear matching projected grantors without regranting');
select ok((select created_by_member_id is null from amux.app_cron_jobs where app_id=:'a')
  and (select updated_by_member_id is null from amux.app_env_vars where app_id=:'a'),'actor removal cleans operator references');
rollback to identities;
select lives_ok(format('delete from auth.users where id=%L',:'giver'),'remove granting user');
select is((select count(*) from amux.app_grants where principal_user_id in (:'native',:'recipient')
  and granted_by_user_id is null and level='read'),4::bigint,'preserve native and legacy grants minus deleted identity');
select ok((select created_by_user_id is null from amux.app_cron_jobs where app_id=:'a')
  and (select updated_by_user_id is null from amux.app_env_vars where app_id=:'a'),'user deletion cleans operator references');
select is(amux.app_environment_cutover(:'a'),:'stopped'::jsonb,'identity cleanup never thaws the app');
rollback to changed;
select is(amux.revert_app_environment(:'a',:'rev',1,:'active',:'api',:'eid','dev','run1'),2::bigint,'guarded revert');
select ok(amux.app_environment_audit(:'a') @> '{"generation":2,"cutover":2,"phase":"shadow"}'::jsonb
  and amux.app_environment_cutover(:'a')->>'phase'='shadow','revert advances generation');
select throws_ok(:'freeze','55000','cutover_mismatch','cannot freeze a reverted app');
select throws_ok(:'revert','55000','cutover_mismatch','no duplicate revert');
select throws_ok(:'activate','55000','cutover_mismatch','no replay after revert');
select lives_ok(format('update amux.apps set fc_status=''live'' where id=%L',:'a'),'legacy writer restored');
select * from finish();
rollback;
