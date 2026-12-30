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
select * from finish();
rollback;
