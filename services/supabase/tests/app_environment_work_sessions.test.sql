begin;
select no_plan();
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_1b.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','initial','main') returning id ea \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','initial','main') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select pg_temp.cutover(true,pg_temp.secret_check_id());
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset
\set person '00000000-0000-0010-0000-000000000401'
\set reader '00000000-0000-0010-0000-000000000202'
\set member '00000000-0000-0010-0000-000000000402'
insert into amux.app_forge_repos(app_id,remote_url) values(:'a','https://github.com/test/repo.git');
insert into amux.sessions(team_id,app_id,created_by_actor_id,mode,title) values(:'team',:'a',:'person','collab','Work') returning id sid \gset
insert into amux.session_participants(session_id,actor_id) values(:'sid',:'person');
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'a',:'member','read');
select is(amux.app_work_binding(:'admin',:'a',:'sid',null,null),null::jsonb,'unbound session has no default');
select throws_ok(format('select amux.app_work_binding(%L,%L,%L,null,null)',:'reader',:'a',:'sid'),'PT404',null,'not participating');
insert into amux.session_participants(session_id,actor_id) values(:'sid',:'member');
insert into amux.app_environment_permissions values(:'a',:'et',:'member','admin');
select amux.read_app_environment_source(:'admin',:'a',:'et') ->> 'bindingRevision' rev \gset
select throws_ok(format('select amux.app_work_binding(%L,%L,%L,%L,%L)',:'reader',:'a',:'sid',:'et','{}'),'PT403',null,'read cannot bind');
select throws_ok(format('select amux.app_work_binding(%L,%L,%L,%L,%L)',:'admin',:'a',:'sid',:'eb','{}'),'PT404',null,'different app');
select jsonb_build_object('repositoryId','github:31','branch','main','bindingRevision',:'rev') proof \gset
savepoint runtime_only;
insert into amux.action_session_scopes values(:'sid',:'a',:'et');
select throws_ok(format('select amux.app_work_binding(%L,%L,%L,%L,%L)',:'admin',:'a',:'sid',:'et',:'proof'),'PT409',null,'runtime cannot become work');
rollback to runtime_only;
select amux.app_work_binding(:'admin',:'a',:'sid',:'et',:'proof') work \gset
select is(:'work'::jsonb->>'appEnvironmentId',:'et','explicit environment');
select is(amux.app_work_binding(:'admin',:'a',:'sid',:'et',:'proof'),:'work'::jsonb,'idempotent');
select throws_ok(format('select amux.app_work_binding(%L,%L,%L,%L,%L)',:'admin',:'a',:'sid',:'ea',:'proof'),'PT409',null,'same branch different target denied');
update amux.apps set default_work_environment_id=:'et' where id=:'a';
select is(amux.app_work_binding(:'admin',:'a',:'sid',null,null),:'work'::jsonb,'default does not change binding');
select throws_ok(format('insert into amux.action_session_scopes values(%L,%L,%L)',:'sid',:'a',:'et'),'23505',null,'work cannot become runtime');
select throws_ok(format('select amux.app_work_binding(%L,%L,%L,%L,%L)',:'admin',:'a',:'sid',:'et',
  :'proof'::jsonb||'{"repositoryId":"github:32"}'),'PT409',null,'repository replacement');
savepoint check_freeze;
update amux.app_environments set frozen=true where id=:'et';
select throws_ok(format('select amux.app_work_binding(%L,%L,%L,null,null)',:'admin',:'a',:'sid'),'PT409',null,'frozen');
rollback to check_freeze;
savepoint check_revoke;
update amux.app_environment_permissions set level='none' where app_id=:'a' and app_environment_id=:'et' and member_id=:'member';
select throws_ok(format('select amux.app_work_binding(%L,%L,%L,null,null)',:'reader',:'a',:'sid'),'PT404',null,'environment access revoked');
rollback to check_revoke;
update amux.app_environments set branch='other' where id=:'et';
update amux.app_environments set branch='main' where id=:'et';
select throws_ok(format('select amux.app_work_binding(%L,%L,%L,null,null)',:'admin',:'a',:'sid'),'PT409',null,'branch ABA fails');
update amux.apps set default_work_environment_id=:'ea' where id=:'a';
update amux.app_environments set lifecycle='recycled' where id=:'et';
select throws_ok(format('select amux.app_work_binding(%L,%L,%L,null,null)',:'admin',:'a',:'sid'),'PT404',null,'recycled');
delete from amux.session_participants where session_id=:'sid' and actor_id=:'person';
select throws_ok(format('select amux.app_work_binding(%L,%L,%L,null,null)',:'admin',:'a',:'sid'),'PT404',null,'membership revoked');
select ok(not has_function_privilege('authenticated','amux.app_work_binding(uuid,uuid,uuid,uuid,jsonb)','execute')
 and not has_table_privilege('service_role','amux.app_environment_work_sessions','insert'),'internal RPC only');
select * from finish();
rollback;
