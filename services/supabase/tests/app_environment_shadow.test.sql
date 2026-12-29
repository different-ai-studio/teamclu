-- a1_shadow
begin;
select plan(41);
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
-- T1 was the last variable change before deployment T2.
update amux.apps set env_updated_at='2026-10-01T10:00:00Z',env_deployed_at='2026-10-02T10:00:00Z' where id=:'a';
select amux.app_environment_inventory(:'a')->'variables' as t1,
  amux.app_environment_inventory(:'a')->'deployed' as t2 \gset
select jsonb_set(jsonb_set(:'p','{current,variablesRevision}',:'t1'),'{historical,config,variablesRevision}',:'t1') as p \gset
select amux.app_environment_source_revision(:'a') as rev, amux.app_environment_source_revision(:'b') as revb \gset
select ok(not has_function_privilege('authenticated','amux.stage_app_environment(uuid,text,jsonb)','execute'),'service only');
set local role service_role;
select throws_ok(format('select amux.stage_app_environment(%L,%L,%L)',:'a',:'rev',
  :'p'::jsonb || '{"disposition":"wait"}'),'P0001','shadow_not_ready','only ready');
select amux.stage_app_environment(:'a',:'rev',:'p') as eid \gset
select is(amux.initial_app_environment(:'a'),:'eid'::uuid,'T01 fixed initial');
select ok((select default_environment_id=:'eid' and default_work_environment_id=:'eid' and multi_environment_enabled_at is null
  from amux.apps where id=:'a'),'defaults');
select is((select phase from amux.app_environment_migrations where app_id=:'a'),'shadow','no cutover');
select is((select checkpoint->>'recovery' from amux.app_environment_migrations where app_id=:'a'),'retained_instance','replacement evidence');
select ok((select count(*)=2 and bool_and(infra_profile is null) from amux.app_environment_bindings where environment_id=:'eid'),'legacy resources');
select current_deployment_id as live,latest_attempt_id as attempt from amux.app_environments where id=:'eid' \gset
select ok((select not recoverable and status='succeeded' and git_sha=repeat('a',40) and config_ref<>desired_config_ref
  from amux.app_environment_deployments d join amux.app_environments e on e.id=d.environment_id
  where d.id=:'live'),'keeps old version separate from draft');
select is((select status from amux.app_environment_deployments where id=:'attempt'),'failed','latest failed');
update amux.app_environments set name='renamed',branch='custom' where id=:'eid';
select is(amux.stage_app_environment(:'a',:'rev',:'p'),:'eid'::uuid,'T02 rerun after rename');
select is((select count(*) from amux.app_environments where app_id=:'a'),1::bigint,'once');
select is((select count(*) from amux.app_environment_deployments where environment_id=:'eid'),2::bigint,'same attempts');
select throws_ok(format('select amux.stage_app_environment(%L,%L,%L)',:'a','old',:'p'),'P0001','shadow_revision_changed','T03 stale');
reset role;
insert into amux.app_lifecycle_operations(app_id,kind) values (:'b','delete');
select throws_ok(format('select amux.stage_app_environment(%L,%L,%L)',:'b',amux.app_environment_source_revision(:'b'),:'p'),
  'P0001','shadow_busy','pending lifecycle with matching revision');
delete from amux.app_lifecycle_operations where app_id=:'b';
insert into amux.app_copy_jobs(user_id,source_app_id,source_type,target_team_id,target_org_id,target_actor_id,
  target_app_id,target_slug,name,idempotency_key) values (:'creator',:'a','static_web',:'team',:'org',:'actor',:'b','new','new','new');
select throws_ok(format('select amux.stage_app_environment(%L,%L,%L)',:'b',amux.app_environment_source_revision(:'b'),:'p'),
  'P0001','shadow_busy','pending copy target');
delete from amux.app_copy_jobs where target_app_id=:'b';
select throws_ok(format('select amux.stage_app_environment(%L,%L,%L)',:'b',:'revb',:'p'),'23505',null,'T04 conflicting owner');
select is(amux.initial_app_environment(:'b'),null::uuid,'no claim');
select replace(replace(:'p','fn-1','fn-2'),'apps/a/','apps/b/')::jsonb as pb \gset
create function pg_temp.interrupt_stage() returns trigger language plpgsql as $$
begin raise exception 'interrupted'; end $$;
create trigger stop_stage after insert or update on amux.app_environment_migrations
  for each row execute function pg_temp.interrupt_stage();
select throws_ok(format('select amux.stage_app_environment(%L,%L,%L)',:'b',:'revb',:'pb'),'P0001','interrupted','T05 interruption');
select is((select count(*) from amux.app_environments where app_id=:'b'),0::bigint,'no partial rows');
select is(amux.initial_app_environment(:'a'),:'eid'::uuid,'other app preserved');
drop trigger stop_stage on amux.app_environment_migrations;
select amux.stage_app_environment(:'b',:'revb',:'pb') as secondid \gset
select isnt(:'secondid'::uuid,:'eid'::uuid,'same receipt names across apps isolated');
insert into amux.app_env_vars(app_id,key,value) values (:'a','PRIVATE','never_print');
select config_ref as original_config,desired_config_ref as original_draft from amux.app_environment_deployments d
  join amux.app_environments e on e.id=d.environment_id where d.id=:'live' \gset
-- At T3, a fresh inventory can only infer T2 as the historical watermark.
update amux.apps set env_updated_at='2026-10-03T10:00:00Z' where id=:'a';
select amux.app_environment_source_revision(:'a') as newrev,
  amux.app_environment_inventory(:'a')->'variables' as t3 \gset
select jsonb_set(jsonb_set(replace(:'p','fn-1','fn-3')::jsonb,'{current,variablesRevision}',:'t3'),
  '{historical,config,variablesRevision}',:'t2') as draft \gset
select throws_ok(format('select amux.stage_app_environment(%L,%L,%L)',:'a',:'newrev',:'pb'),'23505',null,'refresh conflict');
select is((select source_revision from amux.app_environment_migrations where app_id=:'a'),:'rev','old checkpoint preserved');
select is(amux.stage_app_environment(:'a',:'newrev',:'draft'),:'eid'::uuid,'refresh after T3 draft');
select is(amux.stage_app_environment(:'a',:'newrev',:'draft'),:'eid'::uuid,'same draft can be replayed');
select ok((select checkpoint#>'{deployed,variablesRevision}'=:'t1'::jsonb
  and checkpoint#>'{current,variablesRevision}'=:'t3'::jsonb from amux.app_environment_migrations where app_id=:'a'),
  'keeps T1 and records draft T3 separately');
select is((select config_ref from amux.app_environment_deployments where id=:'live'),:'original_config','same deployment config');
select isnt((select desired_config_ref from amux.app_environments where id=:'eid'),:'original_draft','draft changed');
select throws_ok(format('select amux.stage_app_environment(%L,%L,%L)',:'a',:'newrev',
  jsonb_set(:'draft','{historical,config,auth}','"platform"')),
  'P0001','shadow_deployment_conflict','real historical auth change rejected');
select throws_ok(format('select amux.stage_app_environment(%L,%L,%L)',:'a',:'newrev',
  jsonb_set(:'draft','{historical,config,variablesRevision}','"2026-09-01T10:00:00Z"')),
  'P0001','shadow_deployment_conflict','historical variable claim other than T2 rejected');
select is((select external_id from amux.app_environment_bindings where environment_id=:'eid' and purpose='function'),'fn-3','refresh replaces obsolete resource');
select ok((select name='renamed' and branch='custom' and current_deployment_id=:'live' and latest_attempt_id=:'attempt'
  from amux.app_environments where id=:'eid'),'preserve edits and deployment IDs');
update amux.app_environment_migrations set phase='active' where app_id=:'a';
update amux.app_environments set lifecycle='archived' where id=:'eid';
update amux.apps set default_work_environment_id=null where id=:'a';
create trigger stop_stage after update on amux.app_environment_migrations for each row execute function pg_temp.interrupt_stage();
select is(amux.stage_app_environment(:'a',:'newrev',:'p'),:'eid'::uuid,'T06 active rerun');
select is((select lifecycle from amux.app_environments where id=:'eid'),'archived','lifecycle unchanged');
select is((select default_work_environment_id from amux.apps where id=:'a'),null::uuid,'defaults unchanged');
select throws_ok(format('select amux.stage_app_environment(%L,%L,%L)',:'a','stale',:'p'),
  'P0001','shadow_revision_changed','active verifies fresh inventory without writes');
drop trigger stop_stage on amux.app_environment_migrations;
update amux.apps set fc_status='uninstalled' where id=:'b';
select amux.stage_app_environment(:'b',amux.app_environment_source_revision(:'b'),
  :'pb'::jsonb || '{"group":"G4","servingId":null,"attemptId":null,"attemptResult":null}') as offline \gset
select ok((select current_deployment_id is null and latest_attempt_id is null from amux.app_environments
  where id=:'offline'),'uninstalled stays offline');
select is((select count(*) from amux.app_environment_deployments where environment_id=:'offline'),2::bigint,'history retained');
update amux.apps set fc_status='deploy_error' where id=:'b';
select amux.stage_app_environment(:'b',amux.app_environment_source_revision(:'b'),
  :'pb'::jsonb || '{"group":"first_failed","servingId":null,"historical":null}') as failed_env \gset
select ok((select current_deployment_id is null and latest_attempt_id is not null from amux.app_environments
  where id=:'failed_env'),'first failure has no service');
create function pg_temp.change_source() returns trigger language plpgsql as $$
begin
  insert into amux.app_env_vars(app_id,key,value) values (new.app_id,'DRAFT','never_print');
  return new;
end $$;
create trigger drift after update on amux.app_environment_migrations for each row execute function pg_temp.change_source();
select throws_ok(format('select amux.stage_app_environment(%L,%L,%L)',:'b',amux.app_environment_source_revision(:'b'),:'pb'),
  'P0001','shadow_revision_changed','related row drift during staging aborts entire RPC');
select is((select count(*) from amux.app_env_vars where app_id=:'b'),0::bigint,'rolled back');
select * from finish();
rollback;
