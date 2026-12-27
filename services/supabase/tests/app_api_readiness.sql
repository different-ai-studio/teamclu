begin;
select no_plan();
\i fixtures/app_api_1b.sql
select is(amux.app_api_registry_deploy_enrollment(:'env',:'a',:'teams'),'{"caller":null,"signingKey":null}'::jsonb,'ordinary deployment unchanged');
select is(pg_temp.enroll('provider','p')#>>'{provider,state}','provisioning_key','provider not yet deployed');
insert into amux.app_api_writer_scope values(session_user,:'env');
select app_api_writer.app_api_key_claim('writer',30) job \gset
select ok(app_api_writer.app_api_key_complete((:'job'::jsonb->>'jobId')::uuid,(:'job'::jsonb->>'lease')::uuid,
 E'-----BEGIN PUBLIC KEY-----\nU1BLSQ==\n-----END PUBLIC KEY-----\n',repeat('w',43)),'writer commits key');
select is(amux.app_api_readiness_candidates(:'env','{}',:'teams'),'[]'::jsonb,'out of scope');
select is(amux.app_api_readiness_candidates(:'env',null,:'teams')#>>'{0,attemptId}',null::text,'projection precedes deployment');
\i fixtures/app_api_confirm.sql
savepoint slow_projection;
update amux.app_api_enrollments set updated_at=clock_timestamp()-interval '181 seconds';
select ok(pg_temp.confirm(null,'unverified','projection_pending'),'acknowledge failed projection');
select is((select error_code from amux.app_api_enrollments),'projection_timeout','projection deadline persists across process restarts');
rollback to slow_projection;
select ok(pg_temp.confirm(null,'unverified'),'projection alone');
select is((select state from amux.app_api_enrollments),'waiting_deploy','proof alone never grants access');
\i fixtures/app_api_deploy.sql
select is(amux.app_api_readiness_candidates(:'env',null,:'teams')#>>'{0,functionId}','provider-b','actual deployment provider id');
select is(amux.app_api_readiness_candidates(:'env',null,:'teams')#>>'{0,deployMarker}',md5('b-key'),'actual deployment marker');
select is(amux.app_api_readiness_candidates(:'env',null,:'teams')#>>'{0,artifactKind}','fc-zip-checksum','actual artifact kind');
select is(amux.app_api_readiness_candidates(:'env',null,:'teams')#>>'{0,artifactIdentity}','1234567890','actual artifact identity');
select ok(not pg_temp.confirm(gen_random_uuid()),'stale attempt');
select ok(not pg_temp.confirm(:'attempt','verified'),'no self-reported verified');
select ok(not pg_temp.confirm(:'attempt','probe_passed',null,repeat('b',43)),'wrong fingerprint');
select ok(not pg_temp.confirm(:'attempt','risk_accepted'),'worker cannot waive guard');
select ok(pg_temp.confirm(:'attempt','unverified','guard_unverified'),'missing guard recorded');
select is(amux.app_api_enrollment_action(:'env',:'b',:'admin',:'teams','provider','risk','acknowledge_guard_risk',
 (select version from amux.app_api_enrollments where role='provider'),:'attempt')#>>'{provider,guardStatus}','risk_accepted','risk bound to attempt');
select ok(pg_temp.confirm(:'attempt','risk_accepted'),'current admin waiver works');
select generation g from amux.app_api_environments where id=:'env' \gset
select ok(pg_temp.confirm(:'attempt','risk_accepted'),'duplicate ready confirmation');
select is((select generation from amux.app_api_environments where id=:'env'),:g::bigint,'duplicate confirmation cannot enqueue');
select is((select deployed_attempt_id from amux.app_api_signing_keys),:'attempt'::uuid,'same attempt remains bound');
update amux.apps set fc_status='awaiting_build',deploy_token='new-token',deploy_attempt_id=gen_random_uuid() where id=:'b';
select is((select guard_status from amux.app_api_enrollments where role='provider'),'unverified','redeploy clears waiver');
select ok(not pg_temp.confirm(:'attempt'),'old proof rejected during deploy');
select * from finish();
rollback;
