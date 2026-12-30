begin;
select no_plan();
\i fixtures/app_promotion.psql
select throws_ok(format('select amux.app_change_request(''policy'',%L)',:'base'::jsonb||:'policy'::jsonb||
 jsonb_build_object('userId',:'reader')),'PT403',null,'reader cannot edit');
select throws_ok(format('select amux.app_change_request(''list'',%L)',:'base'::jsonb||
 jsonb_build_object('appEnvironmentId',:'eb')),'PT404',null,'foreign target');
select is(amux.app_change_request('policy',:'base'::jsonb||:'policy'::jsonb)->>'revision','1','first revision');
select ok((select protected from amux.app_environments where id=:'ea'),'legacy operations protected');
select throws_ok(format('select amux.app_change_request(''policy'',%L)',:'base'::jsonb||:'policy'::jsonb),
 'PT409',null,'stale policy');
select is(amux.app_change_request('list',:'base')#>>'{policy,mode}','approval_required','policy visible');
insert into amux.app_forge_repos(app_id,remote_url) values(:'a','https://github.com/test/repo.git');
insert into amux.app_environment_permissions(app_id,app_environment_id,member_id,level)
 values(:'a',:'ea',:'reviewer','none');
select :'base'::jsonb||jsonb_build_object('userId',:'reader') viewer \gset
select is(amux.effective_environment_role(:'reviewer',:'a',:'ea'),'none','reviewer lacks target access');
select is(amux.app_change_request('targets',:'viewer'::jsonb-'appEnvironmentId'),
 jsonb_build_object('items',jsonb_build_array(jsonb_build_object('name','initial','appEnvironmentId',:'ea',
 'bindingRevision',(select binding_revision::text from amux.app_environments where id=:'ea')))),
 'only the review target is visible, without runtime data');
select is(amux.app_change_request('remote',:'viewer')#>>'{remote,remoteUrl}','https://github.com/test/repo.git',
 'service can verify review remote');
select amux.app_change_request('policy',:'base'::jsonb||:'policy'::jsonb||
 '{"expectedRevision":1,"approverIds":["00000000-0000-0010-0000-000000000401"]}');
select is(amux.app_change_request('targets',:'viewer'::jsonb-'appEnvironmentId'),'{"items":[]}'::jsonb,
 'old reviewer cannot discover target');
select throws_ok(format('select amux.app_change_request(''remote'',%L)',:'viewer'),'PT404',null,'remote gate tracks list');
insert into amux.app_environment_permissions(app_id,app_environment_id,member_id,level)
 values(:'a',:'et',:'reviewer','admin');
select is(amux.app_change_request('targets',:'viewer'::jsonb-'appEnvironmentId')#>>'{items,0,appEnvironmentId}',:'ea',
 'configured source administrator discovers target');
select * from finish();
rollback;
