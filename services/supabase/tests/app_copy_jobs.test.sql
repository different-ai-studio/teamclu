begin;
select plan(99);

insert into public.orgs (id, name) values
  ('00000000-0000-0000-0064-0000000000fa', 'P2.3 org A'),
  ('00000000-0000-0000-0064-0000000000fb', 'P2.3 org B');

insert into auth.users (id, email, aud, role, instance_id) values
  ('00000000-0000-0000-0064-000000000101', 'p23-creator@teamclu.test',  'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('00000000-0000-0000-0064-000000000102', 'p23-grantee@teamclu.test',  'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('00000000-0000-0000-0064-000000000103', 'p23-outsider@teamclu.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('00000000-0000-0000-0064-000000000104', 'p23-stranger@teamclu.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('00000000-0000-0000-0064-000000000105', 'p23-linked-target@teamclu.email', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('00000000-0000-0000-0064-000000000112', 'daemon.p23g@amuxd.run',     'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');

insert into amux.teams (id, slug, name, oid) values
  ('00000000-0000-0000-0064-0000000000a1', 'p23-a1', 'P2.3 A1', '00000000-0000-0000-0064-0000000000fa'),
  ('00000000-0000-0000-0064-0000000000a2', 'p23-a2', 'P2.3 A2', '00000000-0000-0000-0064-0000000000fa'),
  ('00000000-0000-0000-0064-0000000000b1', 'p23-b1', 'P2.3 B1', '00000000-0000-0000-0064-0000000000fb');

insert into amux.actors (id, team_id, actor_type, user_id, display_name) values
  ('00000000-0000-0000-0064-000000000201', '00000000-0000-0000-0064-0000000000a1', 'member', '00000000-0000-0000-0064-000000000101', 'Creator'),
  ('00000000-0000-0000-0064-000000000202', '00000000-0000-0000-0064-0000000000a1', 'member', '00000000-0000-0000-0064-000000000102', 'Grantee'),
  ('00000000-0000-0000-0064-000000000203', '00000000-0000-0000-0064-0000000000a2', 'member', '00000000-0000-0000-0064-000000000103', 'Outsider'),
  ('00000000-0000-0000-0064-000000000204', '00000000-0000-0000-0064-0000000000b1', 'member', '00000000-0000-0000-0064-000000000104', 'Stranger'),
  ('00000000-0000-0000-0064-000000000212', '00000000-0000-0000-0064-0000000000a1', 'agent',  '00000000-0000-0000-0064-000000000112', 'Agent G');
insert into amux.members (id, status) values
  ('00000000-0000-0000-0064-000000000201', 'active'),
  ('00000000-0000-0000-0064-000000000202', 'active'),
  ('00000000-0000-0000-0064-000000000203', 'active'),
  ('00000000-0000-0000-0064-000000000204', 'active');
insert into amux.agents (id, owner_member_id, status) values
  ('00000000-0000-0000-0064-000000000212', '00000000-0000-0000-0064-000000000202', 'active');


insert into amux.actors (id, team_id, actor_type, user_id, display_name) values
  ('00000000-0000-0000-0064-000000000221', '00000000-0000-0000-0064-0000000000b1', 'member', '00000000-0000-0000-0064-000000000105', 'Creator in B');
insert into amux.members (id, status) values ('00000000-0000-0000-0064-000000000221', 'active');

insert into amux.apps (id, team_id, created_by_actor_id, name, slug, type, org_id, git_remote_url, git_auth_kind)
values ('00000000-0000-0000-0064-000000000301', '00000000-0000-0000-0064-0000000000a1',
  '00000000-0000-0000-0064-000000000201', 'Copy source', 'copy-source', 'data_app',
  '00000000-0000-0000-0064-0000000000fa', 'ssh://git@git.example.test/source', 'gitea_deploy_key');

create function pg_temp.enqueue(k text default 'once', n text default 'Copy')
returns amux.app_copy_jobs language sql as $$
  select amux.app_copy_enqueue('00000000-0000-0000-0064-000000000101',
    '00000000-0000-0000-0064-000000000301', '00000000-0000-0000-0064-0000000000b1', k, n, lower(n));
$$;

select ok(amux.app_copy_can_source('00000000-0000-0000-0064-000000000101', '00000000-0000-0000-0064-000000000301'), 'source creator can copy');
insert into amux.app_grants (app_id, principal_user_id, level) values
  ('00000000-0000-0000-0064-000000000301', '00000000-0000-0000-0064-000000000102', 'write');
select ok(not amux.app_copy_can_source('00000000-0000-0000-0064-000000000102', '00000000-0000-0000-0064-000000000301'), 'write grant cannot copy');
update amux.app_grants set level = 'admin' where principal_user_id = '00000000-0000-0000-0064-000000000102';
select ok(amux.app_copy_can_source('00000000-0000-0000-0064-000000000102', '00000000-0000-0000-0064-000000000301'), 'direct app admin with current source membership can copy');
select ok(not amux.app_copy_can_source('00000000-0000-0000-0064-000000000112', '00000000-0000-0000-0064-000000000301'), 'agent cannot copy');
select ok(not amux.app_copy_authorized('00000000-0000-0000-0064-000000000101', '00000000-0000-0000-0064-000000000301', '00000000-0000-0000-0064-0000000000a1'), 'same team refused');
select ok(not amux.app_copy_authorized('00000000-0000-0000-0064-000000000101', '00000000-0000-0000-0064-000000000301', '00000000-0000-0000-0064-0000000000a2'), 'target membership required');
select ok(not amux.app_copy_authorized('00000000-0000-0000-0064-000000000101', '00000000-0000-0000-0064-000000000301', '00000000-0000-0000-0064-0000000000b1'),
  'unlinked target membership cannot be used');
insert into public.users (id, auth_user_id, org_id, mobile, admin_type)
  values ('00000000-0000-0000-0064-000000000105', '00000000-0000-0000-0064-000000000105', '00000000-0000-0000-0064-0000000000fb', '', 2);
insert into public.email_users_links (email, user_id, org_id)
  values ('p23-creator@teamclu.test', '00000000-0000-0000-0064-000000000105', '00000000-0000-0000-0064-0000000000fb');
select is((select id from amux.app_copy_targets('00000000-0000-0000-0064-000000000101', '00000000-0000-0000-0064-000000000301', null, 10)),
  '00000000-0000-0000-0064-0000000000b1'::uuid, 'list includes only the explicitly linked active target team');
select ok(amux.app_copy_authorized('00000000-0000-0000-0064-000000000101', '00000000-0000-0000-0064-000000000301', '00000000-0000-0000-0064-0000000000b1'),
  'a linked active target member gives the source account target placement');
select ok(not amux.app_copy_can_source('00000000-0000-0000-0064-000000000105', '00000000-0000-0000-0064-000000000301'),
  'a linked identity does not inherit direct source administration');
select ok(not has_function_privilege('authenticated', 'amux.app_copy_target_identities(uuid)', 'EXECUTE'),
  'clients cannot enumerate the identity mapping through the app-copy helper');
select ok(not has_table_privilege('authenticated', 'amux.app_copy_jobs', 'SELECT'), 'authenticated cannot read internal task state');
select ok(not has_function_privilege('authenticated', 'amux.app_copy_publish(uuid,uuid)', 'EXECUTE'), 'authenticated cannot execute worker RPC');

select is(amux.app_copy_worker_source('00000000-0000-0000-0064-000000000301')->'databaseExpected',
  'false'::jsonb, 'never deployed data app has no initialization evidence');
-- Reject both directions of a pending database-mode change before allocating IDs.
update amux.apps set type = 'static_web', deployed_type = 'data_app' where id = '00000000-0000-0000-0064-000000000301';
select throws_ok($$ select pg_temp.enqueue('pending-away') $$, '22023', 'app_copy_pending_database_mode');
update amux.apps set type = 'data_app', deployed_type = 'static_web' where id = '00000000-0000-0000-0064-000000000301';
select throws_ok($$ select pg_temp.enqueue('pending-to') $$, '22023', 'app_copy_pending_database_mode');
update amux.apps set deployed_type = 'data_app' where id = '00000000-0000-0000-0064-000000000301';

select is(amux.app_copy_worker_source('00000000-0000-0000-0064-000000000301')->'databaseExpected',
  'true'::jsonb, 'deployed data app must have a schema');
-- Simulate a pre-migration reservation with both pins absent.
alter table amux.app_copy_jobs disable trigger pin_copy_environment;
create temp table copy_fixture as select * from pg_temp.enqueue();
alter table amux.app_copy_jobs enable trigger pin_copy_environment;
update amux.app_environment_creation set enabled=true;
select is((pg_temp.enqueue()).id, (select id from copy_fixture), 'same key yields same reservation');
select throws_ok($$ select pg_temp.enqueue('once', 'Different name') $$, '23505', 'app_copy_idempotency_conflict');
select is((select count(*) from amux.apps where id in (select target_app_id from copy_fixture)), 0::bigint, 'reservation creates no application row');

create temp table copy_claim as select * from amux.app_copy_claim(clock_timestamp() + interval '1 minute');
select is((select id from copy_claim), (select id from copy_fixture), 'worker claims job');
select is((amux.app_copy_claim(clock_timestamp() + interval '1 minute')).id, null::uuid, 'job with active lease is unavailable');
select throws_ok($$ select amux.app_copy_checkpoint((select id from copy_claim), gen_random_uuid(), 'snapshot_pinned', '{}'::jsonb) $$, '55000', 'app_copy_lease_lost');

select throws_ok($$ select amux.app_copy_publish((select id from copy_claim), (select lease_token from copy_claim)) $$, '55000', 'app_copy_lease_lost');
select throws_ok($$ select amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'verified', '{}'::jsonb) $$, '55000', 'app_copy_lease_lost');
select throws_ok($$ select amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'snapshot_pinned',
  '{"sourceCommitSha":null}') $$, '22023', 'app_copy_invalid_checkpoint');
select is((amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'snapshot_pinned',
  '{"sourceCommitSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","sourceOrgId":"00000000-0000-0000-0064-0000000000fa","sourceSlug":"copy-source"}')).stage, 'snapshot_pinned', 'pin step records the source commit');
select throws_ok($$ select amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'snapshot_validated',
  '{"sourceCommitSha":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"}') $$, '22023', 'app_copy_immutable_resources');
select throws_ok($$ select amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'snapshot_validated',
  '{"sourceOrgId":"00000000-0000-0000-0064-0000000000fb"}') $$, '22023', 'app_copy_immutable_resources');
select throws_ok($$ select amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'snapshot_validated',
  '{"sourceSlug":"different-app"}') $$, '22023', 'app_copy_immutable_resources');
select is((amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'snapshot_validated',
  '{"sourceCommitSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","snapshotRef":"temp://job-schema","snapshotChecksum":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"}')).stage,
  'snapshot_validated', 'validation step can repeat the identical pinned SHA');
select throws_ok($$ select amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'git_ready',
  '{"snapshotRef":"temp://other-schema"}') $$, '22023', 'app_copy_immutable_resources');
select throws_ok($$ select amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'git_ready',
  '{"snapshotChecksum":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"}') $$, '22023', 'app_copy_immutable_resources');
select throws_ok($$ select amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'git_ready',
  '{"remoteUrl":"ssh://git@git.example.test/target","targetCommitSha":"malformed","treeId":null}') $$, '22023', 'app_copy_invalid_checkpoint');
select is((amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'git_ready',
  '{"remoteUrl":"ssh://git@git.example.test/target","targetCommitSha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","treeId":"cccccccccccccccccccccccccccccccccccccccc"}')).stage, 'git_ready', 'Git step');
select throws_ok($$ select amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'schema_ready',
  '{}') $$, '22023', 'app_copy_schema_disposition_required');
select is((amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'schema_ready',
  '{"schemaProvisioned":true}')).stage, 'schema_ready', 'schema step');
select is((amux.app_copy_checkpoint((select id from copy_claim), (select lease_token from copy_claim), 'verified', '{}')).stage, 'verified', 'verification step');

update amux.app_copy_jobs set lease_until = clock_timestamp() - interval '1 minute' where id in (select id from copy_claim);
select throws_ok($$ select amux.app_copy_publish((select id from copy_claim), (select lease_token from copy_claim)) $$, '55000', 'app_copy_lease_lost');
truncate copy_claim;
insert into copy_claim select * from amux.app_copy_claim(clock_timestamp() + interval '1 minute');
select is((select resources ->> 'sourceCommitSha' from copy_claim), repeat('a', 40), 'replacement worker retains pinned SHA');

delete from public.email_users_links where user_id = '00000000-0000-0000-0064-000000000105';
select throws_ok($$ select amux.app_copy_publish((select id from copy_claim), (select lease_token from copy_claim)) $$,
  '42501', 'app_copy_not_authorized', 'publish rechecks the linked identity after enqueue');
insert into public.email_users_links (email, user_id, org_id)
  values ('p23-creator@teamclu.test', '00000000-0000-0000-0064-000000000105', '00000000-0000-0000-0064-0000000000fb');
update amux.members set status = 'disabled' where id = '00000000-0000-0000-0064-000000000221';
select throws_ok($$ select amux.app_copy_publish((select id from copy_claim), (select lease_token from copy_claim)) $$, '42501', 'app_copy_not_authorized');
update amux.members set status = 'active' where id = '00000000-0000-0000-0064-000000000221';
update amux.apps set type = 'static_web' where id = '00000000-0000-0000-0064-000000000301';
select throws_ok($$ select amux.app_copy_publish((select id from copy_claim), (select lease_token from copy_claim)) $$, '22023', 'app_copy_pending_database_mode');
update amux.apps set deployed_type = 'static_web' where id = '00000000-0000-0000-0064-000000000301';
select throws_ok($$ select amux.app_copy_publish((select id from copy_claim), (select lease_token from copy_claim)) $$, '22023', 'app_copy_source_changed');
update amux.apps set type = 'data_app', deployed_type = 'data_app' where id = '00000000-0000-0000-0064-000000000301';
update amux.app_copy_jobs set resources = (resources - 'snapshotRef' - 'snapshotChecksum' - 'schemaProvisioned') || '{"treeId":null}' where id in (select id from copy_claim);
select throws_ok($$ select amux.app_copy_publish((select id from copy_claim), (select lease_token from copy_claim)) $$, '22023', 'app_copy_invalid_checkpoint');
update amux.app_copy_jobs set resources = resources || '{"treeId":"cccccccccccccccccccccccccccccccccccccccc"}' where id in (select id from copy_claim);
select throws_ok($$ select amux.app_copy_publish((select id from copy_claim), (select lease_token from copy_claim)) $$, '22023', 'app_copy_schema_disposition_required');
update amux.app_copy_jobs set resources = resources || '{"schemaProvisioned":false}' where id in (select id from copy_claim);

select is((amux.app_copy_publish((select id from copy_claim), (select lease_token from copy_claim))).status, 'succeeded', 'authorized verification atomically publishes');
select ok((select function_naming_mode='app_code' and default_environment_id is null
  from amux.apps where id=(select target_app_id from copy_fixture)), 'old reservation stays on app schema after enable');
update amux.app_environment_creation set enabled=false;
select is((select visibility from amux.apps where id = (select target_app_id from copy_fixture)), 'personal', 'published copy is private');
select is((select created_by_user_id from amux.apps where id = (select target_app_id from copy_fixture)),
  '00000000-0000-0000-0064-000000000105'::uuid, 'target creator is the target organization identity');
select is((select user_id from amux.app_copy_jobs where id = (select id from copy_fixture)),
  '00000000-0000-0000-0064-000000000101'::uuid, 'source identity retains job ownership for status and idempotency');
select is((pg_temp.enqueue()).id, (select id from copy_fixture), 'replay after publication precedes name checks');
select throws_ok($$ select pg_temp.enqueue('another') $$, '23505', 'app_copy_name_conflict');
insert into amux.actors (id, team_id, actor_type, user_id, display_name) values
  ('00000000-0000-0000-0064-000000000223', '00000000-0000-0000-0064-0000000000a2', 'member', '00000000-0000-0000-0064-000000000101', 'Creator in A2');
insert into amux.members (id, status) values ('00000000-0000-0000-0064-000000000223','active');
select throws_ok($$ select amux.app_copy_enqueue('00000000-0000-0000-0064-000000000101',
  '00000000-0000-0000-0064-000000000301', '00000000-0000-0000-0064-0000000000a2',
  'same-org','Copy Source','copy-source') $$, '23505', 'app_copy_name_conflict');
create temp table copy_copied_schema as select * from pg_temp.enqueue('schema', 'Schema');
update amux.app_copy_jobs set status = 'running', stage = 'verified', lease_token = gen_random_uuid(),
  lease_until = clock_timestamp() + interval '1 minute', resources =
  (select resources from amux.app_copy_jobs where id = (select id from copy_claim)) || '{"schemaProvisioned":true,"snapshotRef":"temp://job-schema","snapshotChecksum":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"}'
  where id in (select id from copy_copied_schema);
select is((amux.app_copy_publish((select id from copy_copied_schema),
  (select lease_token from amux.app_copy_jobs where id in (select id from copy_copied_schema)))).status,
  'succeeded', 'a copied schema disposition also permits verified publication');
insert into amux.actors (id, team_id, actor_type, user_id, display_name) values
  ('00000000-0000-0000-0064-000000000222', '00000000-0000-0000-0064-0000000000b1', 'member', '00000000-0000-0000-0064-000000000102', 'Grantee in B');
insert into amux.members (id, status) values ('00000000-0000-0000-0064-000000000222', 'active');
create temp table copy_revoked as select * from amux.app_copy_enqueue(
  '00000000-0000-0000-0064-000000000102', '00000000-0000-0000-0064-000000000301',
  '00000000-0000-0000-0064-0000000000b1', 'will-revoke', 'Revoked', 'revoked');
update amux.app_copy_jobs set status = 'running', stage = 'verified', lease_token = gen_random_uuid(),
  lease_until = clock_timestamp() + interval '1 minute', resources =
  (select resources from amux.app_copy_jobs where id in (select id from copy_copied_schema))
  where id in (select id from copy_revoked);
delete from amux.app_grants where principal_user_id = '00000000-0000-0000-0064-000000000102';
select throws_ok($$ select amux.app_copy_publish((select id from copy_revoked),
  (select lease_token from amux.app_copy_jobs where id in (select id from copy_revoked))) $$, '42501', 'app_copy_not_authorized');

select ok(not has_table_privilege('authenticated', 'amux.app_copy_snapshots', 'SELECT'), 'schema artifact is private');
select ok(not has_function_privilege('service_role', 'amux.app_copy_publish(uuid,uuid)', 'EXECUTE'), 'worker cannot bypass fitted publish RPC');
select ok(not has_function_privilege('service_role', 'amux.app_copy_checkpoint(uuid,uuid,text,jsonb)', 'EXECUTE'), 'worker cannot bypass atomic snapshot checkpoint RPC');
select set_config('request.jwt.claim.sub','00000000-0000-0000-0064-000000000101',true);
set local role authenticated;
select throws_ok($$ update amux.apps set copy_infra_pinned = true where id = '00000000-0000-0000-0064-000000000301' $$,
  '42501', 'app_copy_flags_platform_only');
select throws_ok($$ update amux.apps set copy_deployment_pending = true where id = '00000000-0000-0000-0064-000000000301' $$,
  '42501', 'app_copy_flags_platform_only');
reset role;

select ok((select target_naming_mode='app_code' and target_environment_id is null from copy_revoked),
  'gate off reserves app_code');
update amux.app_environment_creation set enabled=true;
create temp table copy_worker as select * from pg_temp.enqueue('worker', 'Worker');
update amux.app_environment_creation set enabled=false;
select ok((select target_naming_mode='environment_code' and target_environment_id is not null
  and target_environment_id<>target_app_id from copy_worker), 'gate on reserves a separate environment before DDL');
select throws_ok($$update amux.app_copy_jobs set target_environment_id=gen_random_uuid()
  where id=(select id from copy_worker)$$,'23514',null,'environment pin immutable');
create temp table worker_claim as select * from amux.app_copy_claim(clock_timestamp() + interval '1 minute');
select is((select id from worker_claim), (select id from copy_worker), 'worker claim belongs to prepared job');
select is((amux.app_copy_worker_checkpoint((select id from worker_claim), (select lease_token from worker_claim), 'snapshot_pinned',
  '{"sourceCommitSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","sourceOrgId":"00000000-0000-0000-0064-0000000000fa","sourceSlug":"copy-source","sourceInfraProfile":null,"sourceGitOwner":"source","targetInfraProfile":null,"targetGitOwner":"target"}',
  null)).attempts, 0, 'successful stage resets retry allowance');
select throws_ok($$ select amux.app_copy_worker_checkpoint((select id from worker_claim), (select lease_token from worker_claim), 'snapshot_validated',
  '{"targetGitOwner":"foreign","treeId":"cccccccccccccccccccccccccccccccccccccccc"}',null) $$, '22023','app_copy_invalid_checkpoint');
select throws_ok($$ select amux.app_copy_worker_checkpoint((select id from worker_claim),
  (select lease_token from worker_claim), 'snapshot_validated',
  '{"treeId":"cccccccccccccccccccccccccccccccccccccccc","pendingMigrationNames":["../not-a-migration.sql"]}',null) $$,
  '22023','app_copy_invalid_checkpoint');
select ok(not has_function_privilege('authenticated','amux.app_copy_pending_migration_names(uuid,uuid)','EXECUTE'),
  'clients cannot invoke the preview RPC for another user');
select is((amux.app_copy_worker_checkpoint((select id from worker_claim), (select lease_token from worker_claim), 'snapshot_validated',
  jsonb_build_object('treeId',repeat('c',40),'pendingMigrationNames',jsonb_build_array('002_pending.sql'),'snapshotRef',(select id from worker_claim)::text,'snapshotChecksum',repeat('d',64)),
  '{"objects":[],"migrations":[]}')).stage, 'snapshot_validated', 'artifact committed with checkpoint');
select is(amux.app_copy_worker_snapshot((select id from worker_claim), (select lease_token from worker_claim)),
  '{"objects":[],"migrations":[]}'::jsonb, 'current lease can read stored artifact');
select throws_ok($$ select amux.app_copy_worker_checkpoint((select id from worker_claim),
  (select lease_token from worker_claim), 'git_ready', '{"pendingMigrationNames":[],"remoteUrl":"test","targetCommitSha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}',null) $$,
  '22023','app_copy_invalid_checkpoint');
select throws_ok($$ select amux.app_copy_worker_checkpoint((select id from worker_claim), (select lease_token from worker_claim), 'git_ready',
  '{"remoteUrl":"ssh://git@git.example.test/target","targetCommitSha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}',null) $$,
  '22023','app_copy_invalid_checkpoint','cannot enter restore without immutable RDS address');
select jsonb_build_object('account','123','region','cn-hangzhou','instance','db-a','profile',null,
  'endpoints','admin-a:5432/runtime-a:5432','database','tc_org_'||replace(target_org_id::text,'-',''),
  'schema','env_'||replace(target_environment_id::text,'-',''),'role','env_'||replace(target_environment_id::text,'-',''),
  'reader','env_sql_'||replace(target_environment_id::text,'-','')) pgpin from worker_claim \gset
select amux.app_copy_worker_checkpoint((select id from worker_claim), (select lease_token from worker_claim), 'git_ready',
  jsonb_build_object('remoteUrl','ssh://git@git.example.test/target','targetCommitSha',repeat('b',40),'targetDatabase',:'pgpin'::jsonb),null);
select throws_ok($$update amux.app_copy_jobs set resources=jsonb_set(resources,'{targetDatabase,instance}','"db-b"')
  where id=(select id from worker_claim)$$,'22023','app_copy_invalid_checkpoint','copy retries cannot change RDS');
select amux.app_copy_worker_checkpoint((select id from worker_claim), (select lease_token from worker_claim), 'schema_ready',
  '{"schemaProvisioned":true}',null);
select amux.app_copy_worker_checkpoint((select id from worker_claim), (select lease_token from worker_claim), 'verified', '{}',null);
update amux.app_copy_snapshots set expires_at = clock_timestamp() - interval '1 minute'
  where job_id in (select id from worker_claim);
select throws_ok($$ select amux.app_copy_worker_publish((select id from worker_claim), (select lease_token from worker_claim)) $$,
  '22023', 'app_copy_snapshot_invalid');
update amux.app_copy_snapshots set expires_at = clock_timestamp() + interval '1 minute'
  where job_id in (select id from worker_claim);
-- a1_create: interrupt target publication after workspace allocation, then retry.
create temp table original_generator as
  select pg_get_functiondef('amux.new_environment_code()'::regprocedure) as definition;
create or replace function amux.new_environment_code() returns text language sql volatile
  set search_path=pg_catalog as $$ select 'invalid'::text $$;
select throws_ok($$ select amux.app_copy_worker_publish((select id from worker_claim), (select lease_token from worker_claim)) $$,
  '23514',null,'invalid environment rolls back publication');
select ok(not exists(select from amux.apps where id=(select target_app_id from worker_claim))
  and not exists(select from amux.workspaces where id=(select target_workspace_id from worker_claim))
  and not exists(select from amux.app_environments where app_id=(select target_app_id from worker_claim)),
  'failed publication leaves no target');
do $$ begin execute (select definition from original_generator); end $$;
select is((amux.app_copy_worker_publish((select id from worker_claim), (select lease_token from worker_claim))).status,
  'succeeded', 'worker publishes verified pinned database copy');
select throws_ok($$ select amux.app_copy_worker_publish((select id from worker_claim), (select lease_token from worker_claim)) $$,
  '55000','app_copy_lease_lost','completed publish cannot allocate again');
select is((select count(*) from amux.apps a join amux.app_environments e on e.app_id=a.id
  where a.id=(select target_app_id from worker_claim) and a.function_naming_mode='environment_code'
  and a.default_environment_id=e.id and a.default_work_environment_id=e.id and a.multi_environment_enabled_at is null
  and e.branch is null and e.current_deployment_id is null and e.latest_attempt_id is null
  and e.id=(select target_environment_id from copy_worker) and e.name='default' and e.id=amux.initial_app_environment(a.id)),1::bigint,'copy owns one clean default');
update amux.app_environment_creation set enabled=false;
select ok((select copy_infra_pinned and copy_deployment_pending and infra_profile is null
  from amux.apps where id = (select target_app_id from worker_claim))
  and not exists(select 1 from amux.app_copy_snapshots where job_id = (select id from worker_claim)),
  'publication pins even a default profile, sets the deployment gate, and releases snapshot');

select is((select count(*) from amux.app_environment_bindings where environment_id=(select target_environment_id from worker_claim)
  and purpose in ('database','schema','role') and external_id like 'db-a/%'
  and evidence->>'version'='admin-a:5432/runtime-a:5432'),4::bigint,'Copy transfers all reservations at publication');
select is(amux.app_copy_worker_source((select target_app_id from worker_claim))->>'environmentId',
  (select target_environment_id::text from copy_worker),'a copied source resolves its reserved database');
select is(amux.app_copy_worker_source((select target_app_id from worker_claim))->'databaseExpected',
  'true'::jsonb, 'copy with pinned infrastructure must have a schema before its first deploy');
select is(amux.app_copy_pending_migration_names((select target_app_id from worker_claim),'00000000-0000-0000-0064-000000000105'),
  '["002_pending.sql"]'::jsonb, 'direct target admin can review names after artifact release');
select is(amux.app_copy_pending_migration_names((select target_app_id from worker_claim),'00000000-0000-0000-0064-000000000104'),
  null::jsonb, 'other target member cannot read names');
update amux.apps set copy_deployment_pending = false where id in (select target_app_id from worker_claim);
select is(amux.app_copy_pending_migration_names((select target_app_id from worker_claim),'00000000-0000-0000-0064-000000000105'),
  null::jsonb, 'preview retires with setup');
create temp table worker_retention as select * from pg_temp.enqueue('worker-retention', 'Retention');
update amux.app_copy_jobs set status = 'running', stage = 'snapshot_validated', lease_token = gen_random_uuid(),
  lease_until = clock_timestamp() + interval '1 minute', resources = '{"targetGitOwner":"target"}'
  where id in (select id from worker_retention);
insert into amux.app_copy_snapshots (job_id,snapshot) select id, '{}'::jsonb from worker_retention;
select amux.app_copy_transition((select id from worker_retention), (select lease_token from amux.app_copy_jobs
  where id in (select id from worker_retention)), 'fail','app_copy_not_authorized', null);
select ok(not exists(select 1 from amux.app_copy_snapshots where job_id in (select id from worker_retention)),
  'cleanup-pending task loses artifact immediately');
select is((select resources->>'targetGitOwner' from amux.app_copy_jobs where id in (select id from worker_retention)),
  'target','cleanup retains ownership metadata');
create temp table worker_expired as select * from pg_temp.enqueue('worker-expired', 'Expired');
update amux.app_copy_jobs set status = 'running', stage = 'snapshot_validated', lease_token = gen_random_uuid(),
  lease_until = clock_timestamp() + interval '1 minute' where id in (select id from worker_expired);
insert into amux.app_copy_snapshots (job_id,snapshot,expires_at)
  select id, '{}'::jsonb, clock_timestamp()-interval '1 minute' from worker_expired;
select is(amux.app_copy_worker_snapshot((select id from worker_expired), (select lease_token from amux.app_copy_jobs
  where id in (select id from worker_expired))),null::jsonb,'current lease cannot recover expired schema text');
select is(amux.app_copy_sweep_expired_snapshots(),1,'bounded sweep removes expired schema payload');
select is((select status from amux.app_copy_jobs where id in (select id from worker_expired)), 'running',
  'expiry preserves active task metadata for reconciliation');
update amux.apps set copy_deployment_pending = true where id = '00000000-0000-0000-0064-000000000301';
insert into amux.app_grants (app_id, principal_user_id, level) values
  ('00000000-0000-0000-0064-000000000301', '00000000-0000-0000-0064-000000000102', 'admin')
  on conflict do nothing;
delete from amux.app_grants where app_id = '00000000-0000-0000-0064-000000000301'
  and principal_user_id = '00000000-0000-0000-0064-000000000102';
select ok(not has_function_privilege('authenticated', 'amux.confirm_app_copy_deployment(uuid,uuid)', 'EXECUTE'),
  'clients cannot invoke deployment confirmation RPC');
select is(amux.confirm_app_copy_deployment('00000000-0000-0000-0064-000000000301','00000000-0000-0000-0064-000000000102'),
  false, 'revoked direct admin cannot clear setup flag');
select ok((select copy_deployment_pending from amux.apps where id = '00000000-0000-0000-0064-000000000301'),
  'revocation leaves deployment setup pending');
select is(amux.confirm_app_copy_deployment('00000000-0000-0000-0064-000000000301','00000000-0000-0000-0064-000000000112'),
  false, 'agent cannot confirm setup');
select is(amux.confirm_app_copy_deployment('00000000-0000-0000-0064-000000000301','00000000-0000-0000-0064-000000000101'),
  true, 'active direct admin confirms setup');
select ok(not (select copy_deployment_pending from amux.apps where id = '00000000-0000-0000-0064-000000000301'),
  'authorized confirmation clears setup flag');
select is(amux.confirm_app_copy_deployment('00000000-0000-0000-0064-000000000301','00000000-0000-0000-0064-000000000101'),
  true, 'confirmation is idempotent');
select * from finish();
rollback;
