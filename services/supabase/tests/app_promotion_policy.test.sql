begin;
select no_plan();
\i fixtures/app_promotion.psql
select throws_ok(format('select amux.app_change_request(''policy'',%L)',:'base'::jsonb||:'policy'::jsonb||
 jsonb_build_object('userId',:'reader')),'PT403',null,'reader cannot edit');
select throws_ok(format('select amux.app_change_request(''list'',%L)',:'base'::jsonb||
 jsonb_build_object('appEnvironmentId',:'eb')),'PT404',null,'foreign target');
savepoint unsupported;
update amux.app_environments set protected=true where id=:'ea';
select is(amux.app_change_request('list',:'base')->>'canEditPolicy','false','legacy protection cannot be changed');
select throws_ok(format('select amux.app_change_request(''policy'',%L)',:'base'::jsonb||:'policy'::jsonb||
 '{"mode":"direct"}'),'PT409',null,'legacy protection cannot be removed');
rollback to unsupported;
update amux.app_environment_runtime set projection=projection||'{"fc_endpoint":"https://legacy.invalid"}' where environment_id=:'ea';
select is(amux.app_change_request('list',:'base')->>'canEditPolicy','false','cannot protect legacy serving target');
rollback to unsupported;
select is(amux.app_change_request('policy',:'base'::jsonb||:'policy'::jsonb)->>'revision','1','first revision');
select ok((select protected from amux.app_environments where id=:'ea'),'legacy operations protected');
select throws_ok(format('select amux.app_change_request(''policy'',%L)',:'base'::jsonb||:'policy'::jsonb),
 'PT409',null,'stale policy');
select is(amux.app_change_request('list',:'base')#>>'{policy,mode}','approval_required','policy visible');
select :'base'::jsonb||'{"mode":"direct","sourceEnvironmentIds":[],"expectedRevision":1}'::jsonb unlock \gset
savepoint reversible;
select is(amux.app_change_request('policy',:'unlock')->>'protected','false','C2 protection can be removed');
select ok(amux.can_direct_deploy(:'admin',:'a',:'ea'),'direct path available again');
rollback to reversible;
insert into amux.app_forge_repos(app_id,remote_url) values(:'a','https://github.com/test/repo.git');
select :'base'::jsonb||jsonb_build_object('userId',:'reader') viewer \gset
select is(amux.app_change_request('list',:'viewer')->>'canApprove','true','effective admin without app-wide admin');
select ok(not (amux.app_change_request('list',:'viewer')->'policy' ? 'approverIds'),'no named approvers');
update amux.app_environment_permissions set level='none' where app_environment_id=:'ea' and member_id=:'reviewer';
select is(amux.app_change_request('targets',:'viewer'::jsonb-'appEnvironmentId'),'{"items":[]}'::jsonb,
 'old reviewer cannot discover target');
select throws_ok(format('select amux.app_change_request(''remote'',%L)',:'viewer'),'PT404',null,'remote gate tracks list');
insert into amux.app_environment_permissions(app_id,app_environment_id,member_id,level)
 values(:'a',:'et',:'reviewer','write');
select is(amux.app_change_request('targets',:'viewer'::jsonb-'appEnvironmentId')#>>'{items,0,appEnvironmentId}',:'ea',
 'configured source writer discovers target');
select is(amux.app_change_request('list',:'viewer')->'submitSourceEnvironmentIds',jsonb_build_array(:'et'::text),'only authorized source');
select is(amux.app_change_request('list',:'viewer')->>'canApprove','false','no approval through source');
select is(amux.app_change_request('list',:'viewer')->>'canExecute','false','no publishing through source');
\i fixtures/app_promotion_release.psql
select amux.app_change_request('submit',:'submit'::jsonb||jsonb_build_object('userId',:'reader')) req \gset
select is(:'req'::jsonb->>'state','pending','source writer submits without target access');
select throws_ok(format('select amux.app_change_request(''policy'',%L)',:'unlock'),
 'PT409',null,'cannot unprotect with pending request');
select is(amux.effective_environment_role(:'reviewer',:'a',:'ea'),'none','no target access');
select throws_ok(format('select amux.environment_operation(%L,%L,%L,''runtime'',''{}'')',:'reader',:'a',:'ea'),
 'PT404',null,'runtime still inaccessible');
select * from finish();
rollback;
