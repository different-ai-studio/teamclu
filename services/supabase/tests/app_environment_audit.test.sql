-- a1_audit
begin;
select plan(10);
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
select ok(not has_function_privilege('authenticated','amux.app_environment_audit(uuid)','execute')
  and not has_function_privilege('anon','amux.app_environment_audit(uuid)','execute'),'service only');
set local role service_role;
select is(amux.app_environment_audit(:'a')->>'count','0','legacy');
select amux.stage_app_environment(:'a',amux.app_environment_source_revision(:'a'),:'p') as eid \gset
select amux.app_environment_audit(:'a') as result \gset
select is(:'result'::jsonb->>'initialId',:'eid','initial');
select is(:'result'::jsonb->>'servingId','receipt-1','live');
select is(:'result'::jsonb->>'attemptId','receipt-2','failed');
select is(jsonb_array_length(:'result'::jsonb->'bindings'),2,'all bindings');
select ok((:'result'::jsonb->>'configValid')::boolean,'config references');
update amux.app_environment_bindings set subpath='other' where purpose='storage' and environment_id=:'eid';
select isnt(amux.app_environment_audit(:'a')->>'targetRevision',:'result'::jsonb->>'targetRevision','detect changed binding');
update amux.app_environment_deployments set config_ref='diff' where environment_id=:'eid' and status='succeeded';
select is(amux.app_environment_audit(:'a')->>'configValid','false','detect changed deployment');
update amux.apps set default_work_environment_id=null where id=:'a';
select is(amux.app_environment_audit(:'a')->>'workId',null,'read actual default');
select * from finish();
rollback;
