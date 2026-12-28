begin;
select no_plan();
select has_table('amux','app_api_scoped_key_jobs','scoped key jobs use a separate ledger');
\i ../manual/app-secret-cutover-functions.psql
\i fixtures/app_api_1b.sql
insert into amux.app_environments(app_id,name,branch) values(:'a','initial','main') returning id ea \gset
insert into amux.app_environments(app_id,name,branch) values(:'b','initial','main') returning id eb \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select is(pg_temp.cutover(true,pg_temp.secret_check_id()),'enabled','enable scoped credentials');
insert into amux.app_environments(app_id,name,branch) values(:'a','test','main') returning id et \gset
insert into amux.app_api_environments(name) values('secondary') returning id gw2 \gset
insert into amux.app_api_gateway_candidates values(:'a',:'ea',:'env'),(:'a',:'et',:'env'),(:'a',:'et',:'gw2');

insert into amux.app_api_scoped_placements(gateway_environment_id,app_id,app_environment_id,private_suffix)
 select gateway_environment_id,app_id,app_environment_id,'gateway.test' from amux.app_api_gateway_candidates;

select ok(not has_table_privilege(client,'amux.app_api_scoped_key_jobs','select,insert,update,delete,truncate')
 and not has_function_privilege(client,'amux.app_api_finish_scoped_key(uuid,uuid,text)','execute')
 and not has_function_privilege(client,'app_api_writer.app_api_scoped_key_claim(text,integer)','execute')
 and not has_function_privilege(client,'app_api_writer.app_api_scoped_key_complete(uuid,uuid,text,text)','execute')
 and not has_function_privilege(client,'app_api_writer.app_api_scoped_key_fail(uuid,uuid,text)','execute'),
 client||' cannot read jobs or submit writer results')
 from unnest(array['anon','authenticated','service_role']) client;
select ok(not has_function_privilege('authenticated',rpc,'execute') and not has_function_privilege('anon',rpc,'execute')
 and has_function_privilege('service_role',rpc,'execute'),'service only '||rpc)
 from unnest(array['amux.app_api_reserve_scoped_key(uuid,uuid,uuid,uuid,uuid,integer,bigint,bigint)',
                   'amux.app_api_scoped_public_key(uuid,uuid,uuid)']) rpc;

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
select $$-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAkxyjNscNqfKj1TBL53ZD
gUZ4A61qvelc5iJ8Z3Z5Aqyz3Ajy1PHGAJqSVXpCoGtHK1wxwMuaCIIc9XeKX2WB
Zbao7ZDavk922WnJsKYcY+i1pPqGDjF/fobMMIyebUeDQ2rYbjqT5AoqJqkWyx5/
c0i/soD4Izo/jbw1RBBS4DNVSnh2NUmqITGazq+rpHtWXmPPIlMvHDmOH9ACciNX
fOQ9ftmz0otUjtmK+Pcmp0f4LgU2NlRshJ0cSLiwRUq7VfDdQclbOXVDe95s5b8c
0X8z2tlSbAtlPJFmOJ6if1dKt+BDlTNqeVbTefq4f0gzwlw/PXgyBX3+4bIZ0z7r
dve1OZWpDk89vND/UPOY6JOsg5TGfOQvEd3WaHqtnKBKZsyckRk6keb3iCR1s6pI
w3rF9gaGjORD5QUBf5a7FwT4PjqYxcb0mGXdwiD28CstTIBm+XIvawViiJG1jIH8
ECzCYOGS2CIWXPUHjc5szUDEPeE6UZBAdSU4usarzk77AgMBAAE=
-----END PUBLIC KEY-----
$$ new_pem, '6COFg708cnHOr38WdfbCUdZN1BkNxBrEWOuRHEEmAAs' new_fingerprint \gset
select gen_random_uuid() rid, gen_random_uuid() other, gen_random_uuid() sibling \gset
select generation old_gen,binding_revision old_rev from amux.app_environments where id=:'et' \gset
update amux.app_environments set generation=generation+1,binding_revision=binding_revision+1 where id=:'et';
select generation sibling_gen,binding_revision sibling_rev from amux.app_environments where id=:'ea' \gset
select generation gen,binding_revision rev from amux.app_environments where id=:'et' \gset
set local role service_role;
select throws_ok(format('select amux.app_api_reserve_scoped_key(%L,%L,%L,%L,%L,1,%L,%L)',:'env',:'team',:'a',:'et',:'rid',:'old_gen',:'rev'),
 'PT409',null,'delayed first reservation cannot cross generation');
select throws_ok(format('select amux.app_api_reserve_scoped_key(%L,%L,%L,%L,%L,1,%L,%L)',:'env',:'team',:'a',:'et',:'rid',:'gen',:'old_rev'),
 'PT409',null,'delayed first reservation cannot cross binding revision');
select throws_ok(format('select amux.app_api_reserve_scoped_key(%L,%L,%L,%L,%L,1,%L,%L)',:'env',:'b',:'a',:'et',:'rid',:'gen',:'rev'),
 'PT409',null,'wrong team cannot reserve');
select throws_ok(format('select amux.app_api_reserve_scoped_key(%L,%L,%L,%L,%L,1,%L,%L)',:'gw2',:'team',:'a',:'ea',:'rid',:'sibling_gen',:'sibling_rev'),
 'PT409',null,'only candidate gateways can reserve');
select amux.app_api_reserve_scoped_key(:'env',:'team',:'a',:'et',:'rid',1,:'gen',:'rev') job \gset
select is(amux.app_api_reserve_scoped_key(:'env',:'team',:'a',:'et',:'rid',1,:'gen',:'rev'),:'job'::jsonb,'lost reservation response is recoverable');
select is(:'job'::jsonb - array['jobId','keyId'],jsonb_build_object('gatewayEnvironmentId',:'env','teamId',:'team',
 'appId',:'a','appEnvironmentId',:'et','reservationId',:'rid','revision',1,'role','provider','generation','1'),
 'service response contains exact binding without lease');
select matches(:'job'::jsonb->>'keyId','^v2-[0-9a-f-]{36}$','random v2 key ID');
select throws_ok(format('select amux.app_api_reserve_scoped_key(%L,%L,%L,%L,%L,1,%L,%L)',:'env',:'team',:'a',:'et',:'other',:'gen',:'rev'),
 'PT409',null,'concurrent second reservation cannot rotate pending key');
select throws_ok(format($q$select amux.app_api_stage_environment_identity(%L,%L,%L,'provider',null,'old',repeat('X',43))$q$,:'env',:'a',:'et'),
 'PT409',null,'old staging cannot bypass pending reservation');
select throws_ok(format($q$select amux.app_api_stage_environment_identity(%L,%L,%L,'provider',null,%L,repeat('X',43))$q$,:'env',:'a',:'ea',:'job'::jsonb->>'keyId'),
 'PT409',null,'v2 namespace unavailable through old staging');
select amux.app_api_reserve_scoped_key(:'gw2',:'team',:'a',:'et',:'other',1,:'gen',:'rev') second_job \gset
select isnt(:'job'::jsonb->>'keyId',:'second_job'::jsonb->>'keyId','separate gateway keys');
select is(amux.app_api_scoped_public_key(:'env',:'a',:'et'),null,'reservation alone has no public key');
reset role;

select is(app_api_writer.app_api_scoped_key_claim('writer',30),null,'unmapped session cannot claim');
insert into amux.app_api_writer_scope values(session_user,:'env');
select is(app_api_writer.app_api_scoped_key_claim('writer',301),null,'bounded lease');
select app_api_writer.app_api_scoped_key_claim('writer',30) claim \gset
select is(:'claim'::jsonb-'lease',:'job'::jsonb||'{"version":2}'::jsonb,'writer receives only its gateway and complete binding');
select is(app_api_writer.app_api_scoped_key_claim('another',30),null,'unexpired lease prevents second claim');
select (:'claim'::jsonb->>'jobId')::uuid jid,(:'claim'::jsonb->>'lease')::uuid old_lease \gset
update amux.app_api_scoped_key_jobs set lease_until=now() where id=:'jid';
select is(app_api_writer.app_api_scoped_key_complete(:'jid',:'old_lease',:'pem',:'fingerprint'),false,'expired completion denied');
select app_api_writer.app_api_scoped_key_claim('retry',30)->>'lease' retry \gset
select is(app_api_writer.app_api_scoped_key_fail(:'jid',:'old_lease','KEY_WRITE_FAILED'),false,'stale failure denied');
select is(app_api_writer.app_api_scoped_key_fail(:'jid',:'retry','arbitrary'),false,'only known failure codes');
select is(app_api_writer.app_api_scoped_key_fail(:'jid',:'retry','KEY_WRITE_FAILED'),true,'release retryable failure');
select app_api_writer.app_api_scoped_key_claim('retry',30)->>'lease' lease \gset
update amux.app_api_writer_scope set environment_id=:'gw2';
select is(app_api_writer.app_api_scoped_key_complete(:'jid',:'lease',:'pem',:'fingerprint'),false,'recheck writer gateway');
select app_api_writer.app_api_scoped_key_claim('second',30) second_claim \gset
update amux.app_api_writer_scope set environment_id=:'env';
select is(app_api_writer.app_api_scoped_key_complete(:'jid',:'lease','bad',:'fingerprint'),false,'malformed PEM rejected');
select is(app_api_writer.app_api_scoped_key_complete(:'jid',:'lease',
 E'-----BEGIN PUBLIC KEY-----\nZ\n-----END PUBLIC KEY-----\n',:'fingerprint'),false,'truncated PEM rejected');
select is(app_api_writer.app_api_scoped_key_complete(:'jid',:'lease',:'pem','bad'),false,'malformed fingerprint rejected');
select is(app_api_writer.app_api_scoped_key_complete(:'jid',:'lease',:'pem',:'new_fingerprint'),false,
 'valid thumbprint of another key rejected');
select ok((select public_key_pem is null and lease=:'lease' from amux.app_api_scoped_key_jobs where id=:'jid')
 and not exists(select from amux.app_api_environment_identities where reservation_id=:'rid'),
 'wrong thumbprint persists neither PEM nor provider and preserves lease');
select is(app_api_writer.app_api_scoped_key_complete(:'jid',:'lease',overlay(:'pem' placing 'A' from 28 for 1),:'fingerprint'),false,
 'wrong SPKI algorithm header rejected');
select is(app_api_writer.app_api_scoped_key_complete(:'jid',:'lease',replace(:'pem','AgMBAAE=','AgMBAAM='),:'fingerprint'),false,
 'wrong RSA exponent rejected');
select is(app_api_writer.app_api_scoped_key_complete(:'jid',:'lease',replace(:'pem','AgMBAAE=','AgMBAAF='),:'fingerprint'),false,
 'noncanonical padding bits rejected');
select is(app_api_writer.app_api_scoped_key_complete(:'jid',:'lease',:'pem',:'fingerprint'),true,'correct thumbprint on same lease registers provider');
select is((amux.app_api_environment_identity(:'env',:'a',:'et','provider')).reservation_id,:'rid'::uuid,'same reservation becomes provider');
select is(app_api_writer.app_api_scoped_key_fail(:'jid',:'lease','KEY_UNPROVEN'),false,'lost ACK cannot roll back provider');
select is(amux.app_api_reserve_scoped_key(:'env',:'team',:'a',:'et',:'rid',1,:'gen',:'rev'),:'job'::jsonb,'retry after lost completion ACK');
select amux.app_api_reserve_scoped_key(:'env',:'team',:'a',:'ea',:'sibling',1,:'sibling_gen',:'sibling_rev') sibling_job \gset
select isnt(:'sibling_job'::jsonb->>'keyId',:'job'::jsonb->>'keyId','same app and gateway, different environment');
update amux.app_environments set generation=generation+1 where id=:'et';
select generation gen,binding_revision rev from amux.app_environments where id=:'et' \gset
select is(amux.app_api_scoped_public_key(:'env',:'a',:'et'),jsonb_build_object('keyId',:'job'::jsonb->>'keyId',
 'reservationId',:'rid','publicKeyPem',:'pem','thumbprint',:'fingerprint'),'completed identity survives redeploy');
select is(amux.app_api_scoped_public_key(:'env',:'a',:'ea'),null,'sibling never reads another public key');
update amux.app_api_writer_scope set environment_id=:'gw2';
select is(app_api_writer.app_api_scoped_key_complete((:'second_claim'::jsonb->>'jobId')::uuid,(:'second_claim'::jsonb->>'lease')::uuid,
 :'new_pem',:'new_fingerprint'),false,'pending completion fenced by generation');
select throws_ok(format('select amux.app_api_reserve_scoped_key(%L,%L,%L,%L,%L,1,%L,%L)',:'gw2',:'team',:'a',:'et',:'other',:'gen',:'rev'),
 'PT409',null,'stale reservation cannot return');
select amux.app_api_reserve_scoped_key(:'gw2',:'team',:'a',:'et',gen_random_uuid(),1,:'gen',:'rev') reissued \gset
select isnt(:'reissued'::jsonb->>'keyId',:'second_job'::jsonb->>'keyId','stale job cannot block fresh key');
update amux.app_environments set protected=true where id=:'et';
select is(app_api_writer.app_api_scoped_key_claim('blocked',30),null,'protected environment blocks work');
update amux.app_environments set protected=false where id=:'et';
select is(app_api_writer.app_api_scoped_key_claim('blocked',30),null,'binding revision blocks restored policy replay');

-- Uninstall only Test. One provider has completed and the other is still leased.
insert into amux.app_environment_deployments(environment_id,status,verified_at)
 values(:'et','succeeded',now()) returning id dep \gset
update amux.app_environments set current_deployment_id=:'dep' where id=:'et';
insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,external_id)
 values(:'et','function','123','cn-hangzhou','function:fixture','fixture'),
       (:'et','trigger','123','cn-hangzhou','trigger:fixture','http-fixture');
select generation gen,binding_revision rev from amux.app_environments where id=:'et' \gset
select amux.app_api_reserve_scoped_key(:'gw2',:'team',:'a',:'et',gen_random_uuid(),1,:'gen',:'rev');
select app_api_writer.app_api_scoped_key_claim('uninstall',30) pending \gset
select jsonb_build_object('kind','undeploy','idempotencyKey','off',
 'expectedRevision',amux.environment_operation(:'admin',:'a',:'et','read','{}')->>'revision') request \gset
select amux.environment_operation(:'admin',:'a',:'et','begin',:'request') f \gset
select is(amux.app_api_scoped_public_key(:'env',:'a',:'et'),null,'withdrawal closes public key read immediately');
select is(app_api_writer.app_api_scoped_key_complete((:'pending'::jsonb->>'jobId')::uuid,(:'pending'::jsonb->>'lease')::uuid,
 :'new_pem',:'new_fingerprint'),false,'late result cannot enroll during withdrawal');
select amux.app_api_withdrawal_challenges((:'f'::jsonb->>'operationId')::uuid)->0 proof \gset
select is(:'proof'::jsonb->>'reservationId',:'rid','withdrawal names original reservation');
select is(amux.app_api_confirm_withdrawal(:'proof'),false,'staging echo cannot acknowledge a scoped provider');
\i fixtures/app_api_scoped_withdrawal.sql
select ok(pg_temp.publish_withdrawal(:'env'),'registered provider publication');
select ok(pg_temp.publish_withdrawal(:'gw2'),'outstanding reservation publication');
select is(amux.app_api_scoped_withdrawal_challenges((:'f'::jsonb->>'operationId')::uuid,:'env')->0->>'reservationId',
 :'rid','registered provider retains original ID');
select is(jsonb_array_length(amux.app_api_scoped_withdrawal_challenges(null,:'gw2')),3,
 'old, unclaimed and leased reservations all require reconciliation');
select ok(amux.app_api_request_scoped_removal(c,clock_timestamp()),'handoff exact reservation')
 from jsonb_array_elements(amux.app_api_scoped_withdrawal_challenges(null,:'env')||
   amux.app_api_scoped_withdrawal_challenges(null,:'gw2')) c;
-- Simulate the separately authenticated writer's removal receipt.
update amux.app_api_scoped_withdrawals set removed_at=clock_timestamp()
 where app_environment_id=:'et' and removal_requested_at is not null;
select ok(amux.app_api_confirm_scoped_withdrawal(c,clock_timestamp()),'verified key removal')
 from jsonb_array_elements(amux.app_api_scoped_withdrawal_challenges(null,:'env')||
   amux.app_api_scoped_withdrawal_challenges(null,:'gw2')) c;
select amux.environment_uninstall('claim',:'f')->'lease' cleanup \gset
create function pg_temp.complete(l jsonb) returns void language plpgsql as $$
declare step text; req jsonb;
begin
 foreach step in array array['httpTrigger','originDomain','aliases','versions','function'] loop
   req:=l||jsonb_build_object('step',step);
   perform amux.environment_uninstall('start',req);
   perform amux.environment_uninstall('complete',req);
 end loop;
 perform amux.environment_uninstall('finish',l);
end $$;
select pg_temp.complete(:'cleanup');
select generation gen,binding_revision rev from amux.app_environments where id=:'et' \gset
select throws_ok(format('select amux.app_api_reserve_scoped_key(%L,%L,%L,%L,%L,1,%L,%L)',:'env',:'team',:'a',:'et',:'rid',:'gen',:'rev'),
 'PT409',null,'retired ID cannot be reserved');
select amux.app_api_reserve_scoped_key(:'env',:'team',:'a',:'et',gen_random_uuid(),1,:'gen',:'rev') replacement \gset
select isnt(:'replacement'::jsonb->>'keyId',:'job'::jsonb->>'keyId','normal uninstall requires a new key');
update amux.app_api_writer_scope set environment_id=:'env';
select app_api_writer.app_api_scoped_key_claim('first',30) first_job \gset
select app_api_writer.app_api_scoped_key_claim('second',30) next_job \gset
select value fresh from jsonb_array_elements(jsonb_build_array(:'first_job'::jsonb,:'next_job'::jsonb))
 where value->>'appEnvironmentId'=:'et' \gset
select is(app_api_writer.app_api_scoped_key_complete((:'fresh'::jsonb->>'jobId')::uuid,(:'fresh'::jsonb->>'lease')::uuid,
 :'pem',:'fingerprint'),false,'retired fingerprint rejected');
select is(amux.app_api_scoped_public_key(:'env',:'a',:'et'),null,'failed identity insert rolls back PEM');
select is(app_api_writer.app_api_scoped_key_complete((:'fresh'::jsonb->>'jobId')::uuid,(:'fresh'::jsonb->>'lease')::uuid,
 :'new_pem',:'new_fingerprint'),true,'new fingerprint can be registered');
select * from finish();
rollback;
