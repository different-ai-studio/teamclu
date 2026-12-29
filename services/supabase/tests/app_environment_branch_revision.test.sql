begin;
select no_plan();
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_1b.sql
\set creator '00000000-0000-0010-0000-000000000201'
\set reader '00000000-0000-0010-0000-000000000202'
insert into amux.app_environments(app_id,name,branch) values(:'a','initial','main') returning id ea \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','initial','main') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select pg_temp.cutover(true,pg_temp.secret_check_id());
select throws_ok(format('select amux.read_app_environment_source(%L,%L,null)',:'creator',:'a'),'PT409',null,'local only');
insert into amux.app_forge_repos(app_id,remote_url) values(:'a','https://github.com/test/repo.git');
select throws_ok(format('select amux.read_app_environment_source(%L,%L,%L)',:'creator',:'a',:'eb'),'PT404',null,'foreign target');
select throws_ok(format('select amux.read_app_environment_source(%L,%L,null)',:'reader',:'a'),'PT404',null,'no source access');
insert into amux.app_member_access(app_id,member_id,permission_level)
 values(:'a','00000000-0000-0010-0000-000000000402','read');
select is(amux.read_app_environment_source(:'reader',:'a',null)->'remote'->>'remoteUrl','https://github.com/test/repo.git','app read permits discovery');
insert into amux.app_environment_permissions values(:'a',:'ea','00000000-0000-0010-0000-000000000402','none');
select throws_ok(format('select amux.read_app_environment_source(%L,%L,%L)',:'reader',:'a',:'ea'),'PT404',null,'hidden target');
select amux.read_app_environment_source(:'creator',:'a',:'ea') source \gset
select is(:'source'::jsonb->>'branch','main','registered branch');
create function pg_temp.rebind(op text,body jsonb) returns jsonb language sql as $$
 select amux.manage_app_environment_branch('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000011',op,body)
$$;
select jsonb_build_object('appEnvironmentId',:'ea','branch','team/main','expectedBindingRevision',:'source'::jsonb->>'bindingRevision') patch \gset
select throws_ok(format('select pg_temp.rebind(''inspect'',%L)',:'patch'::jsonb-'expectedBindingRevision'),'PT400',null,'missing revision');
select pg_temp.rebind('inspect',:'patch') evidence \gset
select throws_ok(format('select pg_temp.rebind(''patch'',%L)',:'patch'::jsonb||:'evidence'::jsonb||'{"expectedBindingRevision":"999"}'),'PT409',null,'patch rejects stale caller even with fresh evidence');
select is(pg_temp.rebind('patch',:'patch'::jsonb||:'evidence'::jsonb)->>'branch','team/main','verified patch');
select throws_ok(format('select pg_temp.rebind(''inspect'',%L)',:'patch'),'PT409',null,'inspect rejects stale caller');
select throws_ok(format('select pg_temp.rebind(''patch'',%L)',:'patch'::jsonb||:'evidence'::jsonb),'PT409',null,'patch rejects stale evidence');
select amux.read_app_environment_source(:'creator',:'a',:'ea') current_source \gset
update amux.app_forge_repos set remote_url='https://github.com/test/new.git' where app_id=:'a';
update amux.app_forge_repos set remote_url='https://github.com/test/repo.git' where app_id=:'a';
select isnt(amux.read_app_environment_source(:'creator',:'a',:'ea')->>'bindingRevision',:'current_source'::jsonb->>'bindingRevision','remote ABA invalidates pins');
select ok(not has_function_privilege('authenticated','amux.read_app_environment_source(uuid,uuid,uuid)','execute')
 and not has_function_privilege('anon','amux.manage_app_environment_branch(uuid,uuid,text,jsonb)','execute'),'service only');
select * from finish();
rollback;
