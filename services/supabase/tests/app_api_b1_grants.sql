begin;
select no_plan();
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql

-- Exercise the service RPCs in one statement so a late reservation failure
-- must also unwind the intent, caller secret and request ledger.
create function pg_temp.first_grant(actor uuid, a uuid, ce uuid, b uuid, te uuid, op uuid,
  method text, path text, request uuid, reservation uuid, stale boolean default false)
returns uuid language plpgsql as $$
declare s jsonb; edge uuid; gateway uuid; provider jsonb;
begin
  s:=amux.app_api_resolve_environment_edge(actor,a,ce,b,te,op,method,path);
  gateway:=(s->>'gatewayEnvironmentId')::uuid;
  edge:=amux.app_api_prepare_environment_edge(actor,a,ce,b,te,op,method,path,s,request);
  provider:=amux.app_api_scoped_binding(gateway,b,te,'provider');
  perform amux.app_api_issue_environment_caller(gateway,a,ce,(s->>'callerGeneration')::bigint,
    request,gen_random_uuid(),gen_random_uuid()::text);
  perform amux.app_api_reserve_scoped_key(gateway,(s->>'teamId')::uuid,b,te,
    coalesce((provider->>'reservationId')::uuid,reservation),1,
    (s->>'targetGeneration')::bigint,(s->>'targetBindingRevision')::bigint+stale::int);
  return edge;
end $$;

select gen_random_uuid() edge,gen_random_uuid() reservation \gset
select format('select pg_temp.first_grant(%L,%L,%L,%L,%L,%L,''GET'',%L,%L,%L,false)',
  :'actor',:'a',:'ea',:'b',:'eb',:'op',:'path',:'edge',:'reservation') grant_sql \gset
select format('select amux.app_api_revoke_environment_edge(%L,%L)',:'actor',:'edge') revoke_sql \gset
select ok(not has_function_privilege(r,'amux.app_api_prepare_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text,jsonb,uuid)','execute')
  and not has_function_privilege(r,'amux.app_api_revoke_environment_edge(uuid,uuid)','execute'),
  r||' cannot directly grant or revoke') from unnest(array['anon','authenticated']) r;

delete from amux.app_grants where app_id=:'b' and principal_user_id=:'writer';
insert into amux.app_member_access(app_id,member_id,permission_level)
  values(:'a',:'bob','admin'),(:'b',:'bob','admin');
set local role service_role;
select lives_ok(replace(:'lookup',:'actor',:'bob'),'provider admin can resolve before demotion');
reset role;
update amux.app_member_access set permission_level='write' where app_id=:'b' and member_id=:'bob';
set local role service_role;
select is(amux.read_environment_snapshot(:'bob',:'a',:'ea')->>'effectiveRole','admin','caller remains admin');
select throws_ok(replace(:'grant_sql',:'actor',:'bob'),'PT403',null,'demoted provider cannot grant as caller admin');
select throws_ok(replace(:'grant_sql','GET','POST'),'PT409','app_api_operation_conflict','wrong method denied');
select throws_ok(replace(:'grant_sql',:'path',:'path'||'/extra'),'PT409','app_api_operation_conflict','extra path denied');
select throws_ok(replace(:'grant_sql','false','true'),'PT409','invalid_key_scope','late stale key reservation aborts');
reset role;
select ok(not exists(select from amux.app_api_environment_identities)
  and not exists(select from amux.app_api_environment_edges)
  and not exists(select from amux.app_secrets where app_id=:'a')
  and not exists(select from amux.app_api_issuance_requests)
  and not exists(select from amux.app_api_scoped_key_jobs),'denials leave no intent, issuance, identity, secret or job');

-- Another producer already owns the same provider version on A.Prod -> B.Test.
select gen_random_uuid() other_request,gen_random_uuid() other_reservation \gset
select format('select pg_temp.first_grant(%L,%L,%L,%L,%L,%L,''GET'',%L,%L,%L,false)',
  :'actor',:'a',:'ap',:'b',:'bt',:'op',:'path',:'other_request',:'reservation') other_sql \gset
select generation gen,binding_revision rev from amux.app_environments where id=:'bt' \gset
set local role service_role;
select amux.app_api_reserve_scoped_key(:'env',:'team',:'b',:'bt',:'other_reservation',1,:'gen',:'rev') job \gset
select throws_ok(:'other_sql','PT409','key_reservation_conflict','cannot take over an unrelated pending key');
reset role;
select ok(not exists(select from amux.app_api_environment_identities)
  and not exists(select from amux.app_api_environment_edges)
  and not exists(select from amux.app_api_environment_edge_audit)
  and not exists(select from amux.app_secrets where app_id=:'a')
  and not exists(select from amux.app_api_issuance_requests),'conflict rolls back all new grant and caller writes');
select is((select count(*) from amux.app_api_scoped_key_jobs),1::bigint,'only original reservation remains');
insert into amux.app_api_writer_scope values(session_user,:'env');
select app_api_writer.app_api_scoped_key_claim('writer',30) claim \gset
select is(:'claim'::jsonb->>'jobId',:'job'::jsonb->>'jobId','original pending job remains claimable');
-- Independent Node crypto RSA-3072 public fixtures with RFC 7638 SHA-256 thumbprints.
select $$-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAw/pAZdFVIVbmshAuqbax
5Z0u2gtkci7sIoc+G7cEEE0WmOu+fEvtE3cVo6yamXbvKd6UWE96hRxYlXGYs3jQ
/JNSXrSQSXcv28NF47o/0TUgAlUIfF5OuSeqt25xRWv4/AOinMpouA35/q7W7Dpt
RnN6QasRY9W+icec3G/weoiDBzdGlHwOH740I0bnU6sZ5oik13gSwMSBnOOMgTey
4n75BqNBoTNYrhFN5LAFodSY0WuHTgTF+SukPbvbrsYLHuaStem2rD8TDhUaGn7p
1sddA00ys1IpzlSiXdy4mAtipDUHGcrKig7IIwasu40meNWA8aOE8Htzx4nb48lR
cp8aAFmeCrvKSwzQANyacH0rZctVAmSBsVjmkBnHL0RoGB7T0n7pLWuvtlniZ88Y
NReAsNxmwr4ye+Qw0g2sJbMU/eCJoeCEzYv5roCTxmFQ9Py5ht9IKLIObzi/dD6Y
h+lJWAHi4ts3QfH0PTZ70Nmm6FjI62cdqP/bTJ5yHak9AgMBAAE=
-----END PUBLIC KEY-----
$$ pem, 'f2x2r2pOhvQ3L-W5iFxghWAWiTEOczXLxNh_kXXRRMQ' fingerprint \gset
select ok(app_api_writer.app_api_scoped_key_complete((:'job'::jsonb->>'jobId')::uuid,
  (:'claim'::jsonb->>'lease')::uuid,:'pem',:'fingerprint'),'original writer completes its reservation');

set local role service_role;
select is(amux.actor_team_id(:'actor'),:'team'::uuid,'service resolves actor team for revoke');
select lives_ok(:'grant_sql','target admin can prepare without prior credentials');
select amux.app_api_scoped_binding(:'env',:'a',:'ea','caller') caller \gset
select lives_ok(:'grant_sql','request remains retryable after first secret insertion');
select is(amux.app_api_scoped_binding(:'env',:'a',:'ea','caller'),:'caller'::jsonb,'original caller retained');
select throws_ok(replace(:'grant_sql',:'eb',:'bt'),'PT409','edge_conflict','same request cannot change target environment');
select ok(not amux.app_api_environment_edge_ready(:'edge'),'pending grant has no deployment proof');
select throws_ok(replace(:'revoke_sql',:'actor',:'bob'),'PT403',null,'target writer cannot revoke');
reset role;
select is((select count(*) from amux.app_api_scoped_key_jobs where public_key_pem is null),1::bigint,'one pending provider job');
select is((select count(*) from amux.app_api_environment_edge_audit where action='prepare'),1::bigint,'one intent audit');
select is((select count(*) from amux.app_api_issuance_requests),1::bigint,'one issuance request');
set local role service_role;
select is((select amux.app_api_revoke_environment_edge(:'actor',:'edge')
  where amux.actor_team_id(:'actor')=gen_random_uuid()),null::boolean,'wrong transaction team cannot revoke');
reset role;
select is((select count(*) from amux.app_api_environment_edge_audit where action='revoke'),0::bigint,'no cross-team revoke');
-- A.Prod can share the pending B.Prod key without sharing A.Test's credential.
select gen_random_uuid() shared_edge \gset
select format('select pg_temp.first_grant(%L,%L,%L,%L,%L,%L,''GET'',%L,%L,%L,false)',
  :'actor',:'a',:'ap',:'b',:'eb',:'op',:'path',:'shared_edge',:'reservation') shared_sql \gset
set local role service_role;
select lives_ok(:'shared_sql','second caller can prepare against the same provider');
select amux.app_api_scoped_binding(:'env',:'a',:'ap','caller') shared_caller \gset
select isnt(:'shared_caller'::jsonb->>'secretId',:'caller'::jsonb->>'secretId','caller secrets remain separate');
select ok(amux.app_api_revoke_environment_edge(:'actor',:'edge'),'target admin can revoke');
select ok(amux.app_api_revoke_environment_edge(:'actor',:'edge'),'authorized duplicate succeeds');
select throws_ok(replace(:'revoke_sql',:'actor',:'bob'),'PT403',null,'duplicate rechecks admin');
select throws_ok(:'grant_sql','PT409','edge_conflict','old request cannot revive a revoked edge');
select lives_ok(:'shared_sql','unrevoked sibling request remains retryable');
select is(amux.app_api_scoped_binding(:'env',:'a',:'ap','caller'),:'shared_caller'::jsonb,
  'sibling credential remains unchanged');
reset role;
select is((select id from amux.app_api_environment_edges where revoked_at is null),
  :'shared_edge'::uuid,'only the sibling intent remains active');
select is((select reservation_id from amux.app_api_scoped_key_jobs where app_environment_id=:'eb'),
  :'reservation'::uuid,'both callers retain the original provider reservation');
select is((select count(*) from amux.app_api_environment_edge_audit where action='revoke'),1::bigint,'one revoke audit');
update amux.app_environments set protected=true where id=:'eb';
set local role service_role;
select throws_ok(:'shared_sql','PT409','app_api_context_conflict','protected target blocks retry');
select throws_ok(replace(:'revoke_sql',:'edge',:'shared_edge'),'PT409','protected_environment','protected target blocks direct revoke');
reset role;
update amux.app_environments set protected=false where id=:'eb';
set local role service_role;
select throws_ok(:'shared_sql','PT409','edge_conflict','unprotect does not revalidate an old request');
select amux.app_api_scoped_binding(:'env',:'b',:'bt','provider') registered \gset
select is(:'registered'::jsonb->>'reservationId',:'other_reservation','registered provider retains original ID');
select lives_ok(:'other_sql',
  'same grant request can retry with the registered reservation');
select is(amux.app_api_reserve_scoped_key(:'env',:'team',:'b',:'bt',:'other_reservation',1,:'gen',:'rev'),
  :'job'::jsonb,'grant retry keeps the original provider job and key ID');
reset role;
select is((select count(*) from amux.app_api_environment_edge_audit where edge_id=:'other_request'
  and action='prepare'),1::bigint,'only successful retry records the intent');
select * from finish();
rollback;
