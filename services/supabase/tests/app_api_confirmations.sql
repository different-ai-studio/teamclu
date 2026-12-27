begin;
select no_plan();
\i fixtures/app_api_catalog.sql
\set agent '00000000-0000-0010-0000-000000000203'
\set actor '00000000-0000-0010-0000-000000000403'
insert into auth.users(id,email,aud,role,instance_id) values
 (:'agent','api-agent@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values(:'actor',:'team','agent',:'agent','API Agent');
insert into amux.agents(id,owner_member_id,status) values(:'actor','00000000-0000-0010-0000-000000000401','active');

select has_function('amux','app_api_confirmations',array['uuid','text','uuid','jsonb','jsonb'],'confirmation RPC');
create function pg_temp.agent_catalog(action text,input jsonb default '{}') returns jsonb language sql as $$
 select amux.app_api_catalog('00000000-0000-0010-0000-000000000203',action,
 case when action in ('list','detail') then '00000000-0000-0010-0000-000000000001'::uuid end,'00000000-0000-0010-0000-000000000012',
 input||'{"gatewayEnvironmentId":"00000000-0000-0010-0000-000000000101"}')
$$;
select is(pg_temp.agent_catalog('list')->'items','[]'::jsonb,'active team agent can discover');
select throws_ok($$select pg_temp.agent_catalog('validate')$$,'PT403',null,'owner is admin but agent lacks access');
insert into amux.app_grants(app_id,principal_user_id,level) values(:'b',:'agent','admin');
select is(pg_temp.agent_catalog('validate')->>'version','0','FC app scope derives team from app');
select pg_temp.agent_catalog('draft',pg_temp.draft(0,'first')) draft \gset
select ok(not (pg_temp.agent_catalog('diff',:'draft')#>'{changes,0}' ? 'callerAppIds'),'agent never gets administrator projection');
select throws_ok(format('select pg_temp.agent_catalog(''publish'',%L)',pg_temp.publish(:'draft')),'PT403',null,'agent cannot publish');
select throws_ok(format('select amux.app_api_stage_one_lock_admin(%L,%L)',:'b',:'agent'),'PT403',null,'old admin path fenced');
select throws_ok(format('select amux.app_api_stage_one_list_routes(%L,%L,%L)',:'agent',:'b',:'env'),
 'PT403',null,'static GET refuses an agent with direct admin');
select is(amux.app_api_stage_one_list_routes(:'admin',:'b',:'env'),'[]'::jsonb,'static GET supports active human admin');
select ok(not has_function_privilege('authenticated','amux.app_api_confirmations(uuid,text,uuid,jsonb,jsonb)','execute'),'no caller spoofing');
select ok(not has_table_privilege('service_role','amux.app_api_confirmations','update'),'no direct tampering');
create function pg_temp.confirm(who uuid,action text,input jsonb) returns jsonb language sql as $$
 select amux.app_api_confirmations(who,action,'00000000-0000-0010-0000-000000000001',input||'{"gatewayEnvironmentId":"00000000-0000-0010-0000-000000000101"}',
 '{"00000000-0000-0010-0000-000000000011":"synthetic ciphertext"}')
$$;
select jsonb_build_object('appId',:'b','action','publish','reviewerUserId',:'admin','gatewayEnvironmentId',:'env',
 'input',pg_temp.publish(:'draft')-array['idempotencyKey','digest','expectedVersion'],'idempotencyKey','publish') proposal \gset
set local role service_role;
select throws_ok(format('select pg_temp.confirm(%L,''propose'',%L)',:'admin',:'proposal'),'PT403',null,'only agent proposes');
select throws_ok(format('select pg_temp.confirm(%L,''propose'',%L)',:'agent',jsonb_set(:'proposal','{input,expectedVersion}','1')),
 'PT422',null,'agent cannot guess a draft version');
select pg_temp.confirm(:'agent','propose',:'proposal') receipt \gset
select is(pg_temp.confirm(:'agent','propose',:'proposal'),:'receipt'::jsonb,'same proposal replays');
select is(:'receipt'::jsonb-array['id','teamId','appId','status','action','expiresAt'],'{}'::jsonb,'agent sees minimal receipt');
select throws_ok(format('select pg_temp.confirm(%L,''propose'',%L)',:'agent',jsonb_set(:'proposal','{input,migrationNotes}','"changed"')),
 'PT409',null,'cannot reuse key for changed params');
select jsonb_build_object('id',:'receipt'::jsonb->'id') ref \gset
select throws_ok(format('select pg_temp.confirm(%L,''get'',%L)',:'agent',:'ref'),'PT403',null,'agent cannot read review');
select throws_ok(format('select pg_temp.confirm(%L,''get'',%L)',:'writer',:'ref'),'PT404',null,'wrong reviewer');
select pg_temp.confirm(:'admin','get',:'ref') detail \gset
select is(pg_temp.confirm(:'admin','list','{}')#>'{items,0}',:'detail'::jsonb,'review queue');
select is(jsonb_array_length(:'detail'::jsonb#>'{preview,changes}'),2,'review diff');
select jsonb_build_object('id',:'detail'::jsonb->'id','idempotencyKey','publish-decision','digest',:'detail'::jsonb->'digest') review \gset
select throws_ok(format('select pg_temp.confirm(%L,''approve'',%L)',:'agent',:'review'),'PT403',null,'agent cannot self approve');
select throws_ok(format('select pg_temp.confirm(%L,''approve'',%L)',:'admin',jsonb_set(:'review','{digest}','"bad"')),
 'PT409',null,'digest mismatch');
savepoint rejected;
select is(pg_temp.confirm(:'admin','reject',:'review')->>'status','rejected','reject');
select throws_ok(format('select pg_temp.confirm(%L,''approve'',%L)',:'admin',:'review'),'PT409',null,'rejection final');
rollback to rejected;
reset role;
savepoint disabled;
update amux.agents set status='disabled' where id=:'actor';
select throws_ok(format('select pg_temp.confirm(%L,''approve'',%L)',:'admin',:'review'),'PT403',null,'disabled proposer');
select throws_ok($$select pg_temp.agent_catalog('list')$$,'PT403',null,'disabled agent cannot discover');
rollback to disabled;
savepoint tampered;
update amux.app_api_confirmations set input=input||'{"migrationNotes":"forged"}';
select throws_ok(format('select pg_temp.confirm(%L,''approve'',%L)',:'admin',:'review'),'PT409',null,'stored parameter mismatch');
rollback to tampered;
savepoint expired;
update amux.app_api_confirmations set expires_at=now()-interval '1 minute';
update amux.app_api_confirmations c set digest=amux.app_api_confirmation_digest(c);
select pg_temp.confirm(:'admin','get',:'ref')->>'digest' expired_digest \gset
select throws_ok(format('select pg_temp.confirm(%L,''approve'',%L)',:'admin',:'ref'::jsonb||jsonb_build_object('digest',:'expired_digest')),'PT409',null,'expired');
rollback to expired;
select is((select count(*) from amux.app_api_document_publications),0::bigint,'no premature writes');
select is(pg_temp.confirm(:'admin','approve',:'review')->>'status','approved','approve');
select is(pg_temp.confirm(:'admin','approve',:'review')->>'status','approved','retry');
select is(:'detail'::jsonb#>'{preview,documentOperations,0}',
 pg_temp.catalog('detail',jsonb_build_object('operationId',:'detail'::jsonb#>>'{preview,documentOperations,0,id}')),
 'review sees exact published projection');
select is((select publisher_user_id from amux.app_api_document_publications),:'admin'::uuid,'reviewer publishes once');
select is(pg_temp.confirm(:'agent','status','{"idempotencyKey":"publish"}')->>'status','approved','recover unknown result');

-- No private grant, no owner impersonation. The only output to the agent
-- remains a receipt while the reviewer sees the actual provider projection.
delete from amux.app_grants where app_id=:'b' and principal_user_id=:'agent';
create function pg_temp.propose(kind text,body jsonb,k text) returns jsonb language sql as $$
 select pg_temp.confirm('00000000-0000-0010-0000-000000000203','propose',jsonb_build_object(
 'appId',case when kind in ('withdraw','create','cancel') then '00000000-0000-0010-0000-000000000011'
 else '00000000-0000-0010-0000-000000000012' end,'reviewerUserId','00000000-0000-0010-0000-000000000201',
 'action',kind,'input',body,'idempotencyKey',k));
$$;
create function pg_temp.review(ref jsonb) returns jsonb language sql as $$
 select jsonb_build_object('id',ref->'id','digest',pg_temp.confirm('00000000-0000-0010-0000-000000000201','get',ref)->'digest')
$$;
create function pg_temp.approve(ref jsonb) returns jsonb language sql as $$
 select pg_temp.confirm('00000000-0000-0010-0000-000000000201','approve',ref)
$$;
select jsonb_build_object('operationId',id) op from amux.app_api_operations where app_id=:'b' and path='/internal/api/v1/items' \gset
select :'op'::jsonb||jsonb_build_object('callerAppId',:'a') grant_input \gset
select is((select count(*) from amux.apps where id in (:'a',:'b') and visibility='personal'),2::bigint,
 'both same-team apps remain personal after explicit document publication');
savepoint cross_team;
\set other '00000000-0000-0010-0000-000000000022'
\set foreign_app '00000000-0000-0010-0000-000000000023'
insert into amux.teams(id,slug,name,oid) values (:'other','remote-team','Remote team',:'team');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values
 ('00000000-0000-0010-0000-000000000404',:'other','member',:'admin','Other team');
insert into amux.members(id,status) values ('00000000-0000-0010-0000-000000000404','active');
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,app_code)
 values(:'foreign_app',:'other','00000000-0000-0010-0000-000000000404','Remote caller','remote-caller',
 'static_web',:'team','a-7m2q9vx4n8p5');
select throws_ok(format('select pg_temp.propose(''grant'',%L,''foreign'')',
 :'op'::jsonb||jsonb_build_object('callerAppId',:'foreign_app')),
 'PT404','app_api_not_found','shared owner and org cannot authorize a different team caller');
rollback to cross_team;
select pg_temp.review(pg_temp.propose('grant',:'grant_input','grant')) g \gset
select throws_ok(format('select pg_temp.approve(%L)',:'g'::jsonb||'{"input":{}}'),'PT409',null,'changed input blocked');
select throws_ok(format('select amux.app_api_confirmations(%L,''get'',%L,%L,''{}'')',:'admin',:'team',
 :'g'::jsonb||jsonb_build_object('gatewayEnvironmentId',gen_random_uuid())),'PT404',null,'wrong gateway');
select throws_ok(format('select pg_temp.approve(%L)',:'g'::jsonb||'{"idempotencyKey":"publish-decision"}'),
 'PT409','app_api_idempotency_conflict','decision key cannot authorize another proposal');
select throws_ok(format('select amux.app_api_confirmations(%L,''approve'',%L,%L,''{}'')',:'admin',:'team',
 :'g'::jsonb||jsonb_build_object('gatewayEnvironmentId',:'env')),'PT422',null,'credential preparation failed');
select is(pg_temp.confirm(:'agent','status',:'g')->>'status','pending','failed business write did not consume proposal');
select is((select count(*) from amux.app_api_stage_one_routes),0::bigint,'failed grant rolls back route');
select is((select count(*) from amux.app_api_jobs),0::bigint,'failed grant rolls back job');
savepoint lost_admin;
update amux.app_grants set level='admin' where app_id=:'b' and principal_user_id=:'writer';
select pg_temp.confirm(:'agent','propose',jsonb_build_object('appId',:'b','action','grant','reviewerUserId',:'writer',
 'input',:'grant_input'::jsonb,'idempotencyKey','writer-grant')) delegated \gset
select pg_temp.confirm(:'writer','get',:'delegated')->>'digest' writer_digest \gset
savepoint approved;
select jsonb_build_object('id',:'delegated'::jsonb->'id','digest',:'writer_digest') decision \gset
select is(pg_temp.confirm(:'writer','approve',:'decision')->>'status','approved','active reviewer grants');
update amux.app_grants set level='write' where app_id=:'b' and principal_user_id=:'writer';
select throws_ok(format('select pg_temp.confirm(%L,''get'',%L)',:'writer',:'delegated'),
 'PT403',null,'loss of admin hides previously approved review');
select throws_ok(format('select pg_temp.confirm(%L,''approve'',%L)',:'writer',:'decision'),
 'PT403',null,'loss of admin blocks approval replay');
rollback to approved;
update amux.app_grants set level='write' where app_id=:'b' and principal_user_id=:'writer';
select is(pg_temp.confirm(:'writer','list','{}')->'items','[]'::jsonb,'demoted reviewer lost queue');
select throws_ok(format('select pg_temp.confirm(%L,''approve'',%L)',:'writer',
 jsonb_build_object('id',:'delegated'::jsonb->'id','digest',:'writer_digest')),'PT403',null,'demoted reviewer cannot approve');
rollback to lost_admin;
savepoint downgrade;
update amux.members set status='disabled' where id='00000000-0000-0010-0000-000000000401';
select throws_ok(format('select pg_temp.approve(%L)',:'g'),'PT403',null,'inactive reviewer');
rollback to downgrade;
\i fixtures/app_api_grant_route.sql
savepoint bound;
select pg_temp.grant_route(0,'legacy',array[:'a'::uuid]);
select throws_ok(format('select pg_temp.approve(%L)',:'g'),'PT409',null,'route changed while reviewing');
select is(pg_temp.approve(pg_temp.review(pg_temp.propose('bind',:'op','bind')))->>'status','approved','adopt prior route');
rollback to bound;
select is(pg_temp.approve(:'g')#>>'{preview,operations,0,path}','/internal/api/v1/items','grant exact path');
select is((select count(*) from amux.app_api_stage_one_route_callers),1::bigint,'one approved caller');
savepoint multigateway;
insert into amux.app_api_environments(id,name) values ('00000000-0000-0010-0000-000000000102','other');
select amux.app_api_stage_one_put_route(:'admin','00000000-0000-0010-0000-000000000102',aid,gen_random_uuid(),0,
 '{"method":"GET","path":"/internal/api/v1/other","callerAppIds":[],"enabled":false}','other-'||aid)
 from unnest(array[:'a'::uuid,:'b'::uuid]) aid;
select throws_ok(format('select pg_temp.propose(''grant'',%L,''ambiguous'')',:'grant_input'),
 'PT409','app_api_ambiguous_environment','additional gateway never expands grants');
savepoint caller_exit;
select pg_temp.approve(pg_temp.review(pg_temp.propose('withdraw',:'op','shared-withdraw'))) result \gset
select is(:'result'::jsonb#>'{preview,deployment}',jsonb_build_object('appId',:'a','role','caller','state','waiting_deploy',
 'requiresDeployment',true),'caller sees own deployment requirement without provider attempt');
select is((select count(*) from amux.app_api_stage_one_route_callers),0::bigint,'withdraw on exact shared gateway');
rollback to caller_exit;
select pg_temp.approve(pg_temp.review(pg_temp.propose('revoke',:'grant_input','shared-revoke'))) result \gset
select is(:'result'::jsonb#>>'{preview,deployment,appId}',:'b','provider sees only own deployment');
select is((select count(*) from amux.app_api_stage_one_route_callers),0::bigint,'revoke on exact shared gateway');
rollback to multigateway;
select is(pg_temp.approve(pg_temp.review(pg_temp.propose('revoke',:'grant_input','rev')))->>'status','approved','revoke');
select is(pg_temp.approve(:'g')->>'status','approved','prior receipt survives revocation');
select is((select count(*) from amux.app_api_stage_one_route_callers),0::bigint,'retry does not revive');
select jsonb_build_object('targetAppId',:'b','purpose','reports','operationIds',jsonb_build_array(:'op'::jsonb->'operationId')) body \gset
select is(pg_temp.approve(pg_temp.review(pg_temp.propose('create',:'body','req')))->>'status','approved','create request');
select jsonb_build_object('requestId',id) req from amux.app_api_requests \gset
select throws_ok(format('select pg_temp.propose(''decision'',%L,''probe'')',:'req'::jsonb||
 jsonb_build_object('approvedOperationIds','[]'::jsonb,'callerAppId',:'a')),'PT422',null,'cannot guess requester identity');
select pg_temp.review(pg_temp.propose('decision',:'req'::jsonb||jsonb_build_object('approvedOperationIds',:'body'::jsonb->'operationIds'),'decision')) dec \gset
savepoint cancelled;
select is(pg_temp.approve(pg_temp.review(pg_temp.propose('cancel',:'req','cancel')))->>'status','approved','cancel request');
select throws_ok(format('select pg_temp.approve(%L)',:'dec'),'PT409',null,'cancelled during review');
rollback to cancelled;
select is(pg_temp.approve(:'dec')#>>'{input,callerAppId}',:'a','decision bound to requester App');
select is((select count(*) from amux.app_api_stage_one_route_callers),1::bigint,'decision grants');
select ok(not (pg_temp.approve(pg_temp.review(pg_temp.propose('withdraw',:'op','withdraw')))#>'{preview,operations,0}' ? 'callerAppIds'),
 'withdraw hides other callers');
select is((select count(*) from amux.app_api_stage_one_route_callers),0::bigint,'withdraw removed caller');
select is(pg_temp.approve(pg_temp.review(pg_temp.propose('retire',:'op','retire')))->>'status','approved','retire');
select * from finish();
rollback;
