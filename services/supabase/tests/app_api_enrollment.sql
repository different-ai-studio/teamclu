begin;
select no_plan();
select has_table('amux','app_api_enrollments','enrollment persists roles');
\i fixtures/app_api_1b.sql
select ok(not amux.app_api_registry_allowed(:'env',:'b','{}'),'empty team scope denies enrollment');
select ok(not has_table_privilege('authenticated','amux.app_api_enrollments','SELECT'),'no direct reads');
select ok(not has_table_privilege('service_role','amux.app_api_key_jobs','UPDATE'),'no lease forgery');
select ok(not has_function_privilege('service_role','app_api_writer.app_api_key_claim(text,integer)','EXECUTE'),'API cannot claim');
select is(pg_temp.enroll('caller','first')#>>'{caller,state}','waiting_deploy','caller needs actual deployment');
select ok(not amux.app_api_internal_namespace_reserved(:'b'),'caller alone does not reserve internal paths');
select ok(not has_function_privilege('authenticated','amux.app_api_internal_namespace_reserved(uuid)','EXECUTE'),'namespace probe is service only');
select is(pg_temp.enroll('provider','second')#>>'{provider,state}','provisioning_key','provider queues a key');
select is(pg_temp.enroll('caller','first','another')->'provider','null'::jsonb,'replay returns original response');
select throws_ok($$select pg_temp.enroll('provider','first')$$,'PT409',null,'idempotency key cannot switch roles');
select is(pg_temp.enroll('caller','third','changed')#>>'{caller,version}','1','same identity wins');
select is((select ciphertext from amux.app_secrets where app_id=:'b' and kind like 'app_api_caller:%'),'test-sealed','no replacement');
select is((select count(*) from amux.app_api_stage_one_routes),0::bigint,'enrolling never grants routes');
select throws_ok($$select amux.app_api_enrollment_action('00000000-0000-0010-0000-000000000101',
 '00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000201',
 '{00000000-0000-0010-0000-000000000001}','provider','fourth','suspend',2,null)$$,'PT409',null,'stale generation');
select is(app_api_writer.app_api_key_claim('wrong-scope',30),null::jsonb,'unbound session has no job');
insert into amux.app_api_writer_scope values(session_user,:'env');
select app_api_writer.app_api_key_claim('test',30) job \gset
select is(app_api_writer.app_api_key_claim('other',30),null::jsonb,'exclusive lease');
select ok(not app_api_writer.app_api_key_fail((:'job'::jsonb->>'jobId')::uuid,(:'job'::jsonb->>'lease')::uuid,'unexpected'),'fail code restricted');
update amux.app_api_key_jobs set lease_until=now()-interval '1 second';
select ok(not app_api_writer.app_api_key_fail((:'job'::jsonb->>'jobId')::uuid,(:'job'::jsonb->>'lease')::uuid,'KEY_CONFLICT'),'expired lease');
select app_api_writer.app_api_key_claim('test',30) retry \gset
select is(:'job'::jsonb->'reservationId',:'retry'::jsonb->'reservationId','crash recovery retains reservation');
select is(amux.app_api_enrollment_action(:'env',:'b',:'admin',:'teams','provider','fourth','suspend',1,null)#>>'{provider,state}','suspended','provider suspension');
select ok(not app_api_writer.app_api_key_fail((:'retry'::jsonb->>'jobId')::uuid,(:'retry'::jsonb->>'lease')::uuid,'KEY_CONFLICT'),'suspension cancels lease');
select ok(amux.app_api_internal_namespace_reserved(:'b'),'suspended provider still reserves internal paths');
savepoint other_team;
insert into amux.teams(id,slug,name,oid) values
 ('00000000-0000-0010-0000-000000000022','other-team','Other team',:'team');
update amux.members set status='disabled' where id='00000000-0000-0010-0000-000000000401';
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values ('00000000-0000-0010-0000-000000000403','00000000-0000-0010-0000-000000000022','member',:'admin','Other team');
insert into amux.members(id,status) values ('00000000-0000-0010-0000-000000000403','active');
select throws_ok($$select pg_temp.enroll('caller','first')$$,'PT403',null,'same org in a different team is not enough');
rollback to other_team;
update amux.apps set created_by_user_id='00000000-0000-0010-0000-000000000202' where id=:'b';
select throws_ok($$select pg_temp.enroll('caller','first')$$,'PT403',null,'loss of admin blocks even replays');
delete from amux.apps where id=:'b';
select is((select count(*) from amux.app_api_enrollments where app_id=:'b'),0::bigint,'uninstall removes enrollment');
select * from finish();
rollback;
