begin;
select no_plan();
select ok(not has_function_privilege(r,'amux.app_api_b1_claim_nonce(uuid)','execute')
 and not has_function_privilege(r,'amux.app_api_b1_serving(uuid,uuid,uuid)','execute'),
 r || ' cannot claim a nonce or read serving credentials') from unnest(array['anon','authenticated']) r;
select ok(not has_table_privilege(r,'amux.app_api_b1_nonces','select,insert,update,delete,truncate'),
 r || ' cannot replay by resetting evidence claims') from unnest(array['anon','authenticated','service_role']) r;
select gen_random_uuid() nonce \gset
set local role service_role;
select ok(amux.app_api_b1_claim_nonce(:'nonce'),'first use');
select ok(not amux.app_api_b1_claim_nonce(:'nonce'),'duplicate across receipts rejected');
select is(amux.app_api_b1_serving(gen_random_uuid(),gen_random_uuid(),gen_random_uuid()),null::jsonb,
 'no verified deployment cannot yield credentials');
reset role;

\i fixtures/app_api_b1_entrypoints.psql
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
\i fixtures/app_api_b1_joint.psql
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path') auth_scope \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'auth_scope',gen_random_uuid()) edge \gset
select amux.app_api_issue_environment_caller(:'env',:'a',:'ea',generation,:'edge',gen_random_uuid(),'fixture')
 from amux.app_environments where id=:'ea';
select amux.app_api_reserve_scoped_key(:'env',:'team',:'b',:'eb',gen_random_uuid(),1,generation,binding_revision) job
 from amux.app_environments where id=:'eb' \gset
insert into amux.app_api_writer_scope values(session_user,:'env');
select app_api_writer.app_api_scoped_key_claim('writer',30) claim \gset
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
  (:'claim'::jsonb->>'lease')::uuid,:'pem',:'fingerprint'),'writer completes independent provider reservation');
select pg_temp.b1_joint_deploy(:'edge','prod');
select current_deployment_id live from amux.app_environments where id=:'ea' \gset
set local role service_role;
select is(amux.app_api_b1_serving(:'a',:'ea',:'env')#>>'{deployment,verifiedId}',:'live','verified current caller');
select is(amux.app_api_b1_serving(:'b',:'eb',:'env')#>>'{material,providers,0,key,thumbprint}',:'fingerprint',
 'serving provider contains the bound key');
select is(amux.app_api_b1_serving(:'a',:'ea',:'other'),null::jsonb,'placement without approval cannot read evidence');
select is(amux.app_api_b1_serving(:'a',:'eb',:'env'),null::jsonb,'mismatched application rejected');
reset role;
update amux.app_environments set generation=generation+1 where id=:'ea';
insert into amux.app_environment_deployments(environment_id,status,generation,source_ref,finished_at)
 select id,'failed',generation,'failed',now() from amux.app_environments where id=:'ea' returning id failed \gset
update amux.app_environments set latest_attempt_id=:'failed' where id=:'ea';
select is(amux.app_api_b1_serving(:'a',:'ea',:'env')#>>'{deployment,id}',:'live','failed attempt keeps prior deployment');
update amux.app_api_scoped_origins set trigger_id='wrong' where app_environment_id=:'ea';
select is(amux.app_api_b1_serving(:'a',:'ea',:'env'),null::jsonb,'withdrawn trigger binding fails closed');
select * from finish();
rollback;
