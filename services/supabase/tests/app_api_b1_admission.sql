begin;
\i fixtures/app_api_b1_entrypoints.psql
select no_plan();
\i fixtures/app_api_b1_inventory.sql

select ok(not has_table_privilege(r,'amux.app_api_deploy_scopes','select,insert,update,delete,truncate')
 and not has_function_privilege(r,'amux.app_api_b1_scope_allowed(uuid,uuid,text,uuid)','execute')
 and not has_function_privilege(r,'amux.app_api_b1_scope_allowed(uuid,uuid,text,uuid,text)','execute')
 and not has_function_privilege(r,'amux.app_api_b1_lock(uuid,uuid)','execute'),
 r||' cannot supply or read deployment approval') from unnest(array['anon','authenticated','service_role']) r;
select ok((select relrowsecurity from pg_class where oid='amux.app_api_deploy_scopes'::regclass),'scope RLS enabled');

-- Invoke the real release entrypoint. The client supplies only its source pin.
create function pg_temp.admit(u uuid,actor uuid,a uuid,e uuid) returns uuid language plpgsql as $$
declare f jsonb; s jsonb;
begin
  s:=amux.read_environment_snapshot(actor,a,e);
  f:=amux.begin_environment_release(u,a,e,jsonb_build_object('kind','deploy','expectedRevision',s->>'revision',
    'idempotencyKey',gen_random_uuid(),'attemptId',gen_random_uuid(),'token',gen_random_uuid(),
    'revision',repeat('a',40),'gitCommitSha',repeat('a',40),'sourcePin',jsonb_build_object(
    'appId',a,'appEnvironmentId',e,'branch','main','bindingRevision',s->>'bindingRevision',
    'repositoryId','github:12','commitSha',repeat('a',40),'treeSha',repeat('d',40))));
  return (f->>'operationId')::uuid;
end $$;
select format('select pg_temp.admit(%L,%L,%L,%L)',:'admin',:'actor',:'b',:'eb') admission \gset
select throws_ok(:'admission','55000','lifecycle_conflict','placements and identities alone cannot admit deployment');
savepoint grant_actor;
insert into amux.teams(id,slug,name,oid) values(gen_random_uuid(),'other-team','Other team',:'team') returning id dest \gset
insert into amux.actors(id,team_id,actor_type,user_id,display_name)
 values(gen_random_uuid(),:'dest','member',:'admin','Other actor') returning id outsider \gset
insert into amux.members(id,status) values(:'outsider','active');
select throws_ok(format('select amux.app_api_resolve_environment_edge(%L,%L,%L,%L,%L,%L,''GET'',%L)',
 :'outsider',:'a',:'ea',:'b',:'eb',:'op',:'path'),'PT404','invalid_environment_pair',
 'another team actor of the same user cannot authorize');
rollback to grant_actor;
delete from amux.app_grants where app_id=:'b' and principal_user_id=:'writer';
insert into amux.app_member_access(app_id,member_id,permission_level) values(:'b',:'bob','admin');
select amux.app_api_resolve_environment_edge(:'bob',:'a',:'ea',:'b',:'eb',:'op','GET',:'path') bob_scope \gset
select amux.app_api_prepare_environment_edge(:'bob',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'bob_scope',gen_random_uuid());
update amux.app_member_access set permission_level='write' where app_id=:'b' and member_id=:'bob';
select throws_ok(:'admission','PT403','app_api_forbidden','grant actor demotion blocks an otherwise authorized deployment');
rollback to grant_actor;
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op','GET',:'path',:'scope',gen_random_uuid()) first_edge \gset
savepoint added_edge;
select pg_temp.admit(:'admin',:'actor',:'b',:'eb') old_operation \gset
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'ap',:'b',:'eb',:'op','GET',:'path') late_scope \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ap',:'b',:'eb',:'op','GET',:'path',:'late_scope',gen_random_uuid());
select ok(not amux.app_api_b1_scope_allowed(:'b',:'eb','deploy',:'old_operation',null::text)
 and not amux.app_api_b1_scope_allowed(:'b',:'eb','deploy',:'old_operation'),
 'neither a fence nor a repeated begin may add a new caller to a confirmed operation');
select is((select count(*) from amux.app_api_deploy_scopes where operation_id=:'old_operation'),1::bigint,
 'new grant does not rewrite an older operation');
rollback to added_edge;
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'ap',:'b',:'eb',:'op','GET',:'path') second_scope \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ap',:'b',:'eb',:'op','GET',:'path',:'second_scope',gen_random_uuid()) second_edge \gset
select ok(not exists(select from amux.app_api_deploy_scopes)
  and not amux.app_api_environment_edge_ready(:'first_edge'),'a prepared grant neither approves nor publishes');
select ok(not amux.app_api_b1_scope_allowed(:'b',:'eb','deploy',gen_random_uuid()),'no unconfirmed operation');
savepoint invalid;
update amux.app_environments set frozen=true where id=:'ap';
select throws_ok(:'admission','PT409','app_api_context_conflict','one frozen caller rejects both');
select ok(not exists(select from amux.app_api_deploy_scopes)
  and not exists(select from amux.app_environment_operations where finished_at is null),'no partial approval or operation');
rollback to invalid;
insert into amux.app_api_gateway_candidates values(:'b',:'eb',:'other');
select throws_ok(:'admission','PT409','app_api_ambiguous_environment','two shared gateways rejected');
rollback to invalid;
delete from amux.app_api_gateway_candidates where app_environment_id=:'ap';
select throws_ok(:'admission','PT409','app_api_ambiguous_environment','no shared gateway rejected');
rollback to invalid;
update amux.app_environments set protected=true where id=:'eb';
select throws_ok(:'admission','PT409','protected_environment','protected provider cannot deploy');
rollback to invalid;
update amux.app_api_environment_operations set binding_version=binding_version+1 where app_environment_id=:'eb';
select throws_ok(:'admission','55000','lifecycle_conflict','an old grant does not cover a new route version');
rollback to invalid;
update amux.app_environments set name='Renamed' where id=:'eb';
update amux.apps set default_environment_id=:'bt' where id=:'b';
select throws_ok(replace(:'admission',:'eb',:'bt'),'55000','lifecycle_conflict','default switch transfers no grants');
rollback to invalid;

set local role service_role;
select pg_temp.admit(:'admin',:'actor',:'b',:'eb') deployment \gset
reset role;
select is((select count(distinct edge_id) from amux.app_api_deploy_scopes
 where operation_id=:'deployment' and environment_id=:'eb' and gateway_environment_id=:'env'
 and actor_id=:'actor' and approved_scope->>'targetDeploymentId'=(:'scope'::jsonb->>'targetDeploymentId')),
 2::bigint,'both caller environments pinned to the same actual provider version');
select ok(amux.app_api_b1_scope_allowed(:'b',:'eb','deploy',:'deployment',null::text),'unchanged snapshot accepted');
select ok(not amux.app_api_b1_scope_allowed(:'b',:'bt','deploy',:'deployment',null::text),'sibling cannot replay approval');
savepoint identity_change;
update amux.app_environments set frozen=true where id=:'ea';
select is(amux.app_api_b1_scope_allowed(:'b',:'eb','deploy',:'deployment',null::text),false,
 'post-admission freeze invalidates the fence without leaking context errors');
rollback to identity_change;
update amux.app_api_environment_identities set state='suspended' where app_environment_id=:'ea';
select ok(not amux.app_api_b1_scope_allowed(:'b',:'eb','deploy',:'deployment',null::text),
 'suspending a single caller invalidates the whole deployment fence');
rollback to identity_change;
select ok(amux.app_api_revoke_environment_edge(:'actor',:'second_edge'),'revoke second caller only');
select ok(not amux.app_api_b1_scope_allowed(:'b',:'eb','deploy',:'deployment',null::text)
 and not amux.app_api_b1_scope_allowed(:'b',:'eb','deploy',:'deployment',repeat('a',64)),
 'one revocation blocks success and an unclaimed failure');
select is((select count(*) from amux.app_api_deploy_scopes where operation_id=:'deployment'),2::bigint,
 'revocation never shrinks the original approved set');
-- The intent ledger deliberately retains IDs after the peer is purged.
-- Model a completed attempt whose revoked peer no longer has a physical row.
update amux.app_environment_operations set state='failed',finished_at=clock_timestamp(),result_hash=repeat('f',64)
 where id=:'deployment';
update amux.app_environment_deployments set status='failed',finished_at=clock_timestamp()
 where id=(select attempt_id from amux.app_environment_operations where id=:'deployment');
update amux.app_api_environment_edges set caller_app_environment_id=gen_random_uuid() where id=:'second_edge';
select format('select amux.environment_operation(%L,%L,%L,''read'',''{}'')',:'admin',:'b',:'eb') read_sql \gset
select lives_ok(:'read_sql','failed history with a purged peer cannot block a survivor read');
select lives_ok(:'admission','a new confirmation may deploy with the one remaining caller');
select is((select count(*) from amux.app_api_deploy_scopes where operation_id<>:'deployment'),1::bigint,
 'fresh confirmation excludes the historical peer');
select * from finish();
rollback;
