begin;
select no_plan();
\i fixtures/app_api_b1_inventory.sql
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'scope',gen_random_uuid()) edge \gset
set local role service_role;
select is(amux.app_api_b1_grant_status(:'actor',:'b',:'eb',:'edge'),'pending_deployment','cannot claim publication from intent');
select throws_ok(format('select amux.app_api_b1_grant_status(%L,%L,%L,%L)',:'actor',:'b',:'bt',:'edge'),
 'PT404','invalid_environment_pair','wrong target cannot access an edge');
select ok(amux.app_api_revoke_environment_edge(:'actor',:'edge'),'revoked');
select is(amux.app_api_b1_grant_status(:'actor',:'b',:'eb',:'edge'),'revoking','revocation alone cannot claim verified denial');
reset role;
select ok(not has_function_privilege(r,'amux.app_api_b1_grant_status(uuid,uuid,uuid,uuid)','execute'),
 r||' cannot inspect grants') from unnest(array['anon','authenticated']) r;

-- Independent prior publication and a newer direct ACK, with a stable caller identity.
insert into amux.app_api_environment_edge_attempts(request_id,edge_id,actor_id,context)
 values(gen_random_uuid(),:'edge',:'actor',jsonb_build_object('gatewayGeneration','1',
 'callerIdentity',jsonb_build_array(:'rid'::uuid,1,1,'waiting_deploy'))) returning request_id req \gset
insert into amux.app_api_scoped_observations(request_id,side,snapshot_hash,serving_origin)
 values(:'req','gateway',repeat('d',64),jsonb_build_object('gatewayHost',
 (select gateway_host from amux.app_api_scoped_placements where app_environment_id=:'eb' and gateway_environment_id=:'env')));
select is(amux.app_api_b1_denial_challenges(:'env',null),'[]'::jsonb,'no probing during propagation');
update amux.app_api_environments set applied_generation=generation where id=:'env' returning generation gen \gset
update amux.app_api_jobs set state='succeeded',publisher_snapshot_hash=repeat('e',64),
 publisher_ack_lease_fingerprint=sha256('lease'),stage_one_publisher_owned=true
 where environment_id=:'env' and generation=:'gen' returning id jid \gset
insert into amux.app_api_gateway_releases(environment_id,job_id,generation,snapshot_hash,publisher_instance,direct_routes_hash,acknowledged_at)
 values(:'env',:'jid',:'gen',repeat('e',64),'cloud-api-direct-v1',sha256('[]'),clock_timestamp());
set local role service_role;
select is(amux.app_api_b1_grant_status(:'actor',:'b',:'eb',:'edge'),'revoking','ACK alone is insufficient');
select amux.app_api_b1_denial_challenges(:'env',null)->0 challenge \gset
select is(:'challenge'::jsonb->>'edgeId',:'edge','challenge binds exact edge');
select '{"revision":"r1","proxyIds":["p1","p2"]}' members, jsonb_agg(jsonb_build_object('proxyId',id,
 'nonce',gen_random_uuid(),'status',403,'upstreamHits',0,'challenge',:'challenge'::jsonb) order by id) obs
 from unnest(array['p1','p2']) id \gset
select ok(not amux.app_api_b1_confirm_denial(:'challenge',:'members',:'obs'::jsonb-1),'incomplete inventory rejected');
select ok(not amux.app_api_b1_confirm_denial(:'challenge',:'members',jsonb_set(:'obs','{1,upstreamHits}','1')),
 'upstream denial not a proxy rejection');
select ok(not amux.app_api_b1_confirm_denial(:'challenge',:'members',jsonb_set(:'obs','{0,status}','200')),
 'successful request prevents confirmation');
select ok(amux.app_api_b1_confirm_denial(:'challenge',:'members',:'obs'),'all proxy proofs accepted');
select is(amux.app_api_b1_grant_status(:'actor',:'b',:'eb',:'edge'),'denial_verified','retry reads independently verified denial');
select is(amux.app_api_b1_denial_challenges(:'env',null),'[]'::jsonb,'stop probing verified release');
reset role;
update amux.app_api_environments set generation=generation+1 where id=:'env';
select ok(not amux.app_api_b1_confirm_denial(:'challenge',:'members',:'obs'),'old proof cannot confirm new generation');
select is(amux.app_api_b1_grant_status(:'actor',:'b',:'eb',:'edge'),'revoking','new publication requires fresh proof');
select ok(not has_function_privilege(r,'amux.app_api_b1_confirm_denial(jsonb,jsonb,jsonb)','execute')
 and not has_function_privilege(r,'amux.app_api_b1_denial_challenges(uuid,uuid)','execute'),
 r||' cannot inspect or submit denial proofs') from unnest(array['anon','authenticated']) r;
select * from finish();
rollback;
