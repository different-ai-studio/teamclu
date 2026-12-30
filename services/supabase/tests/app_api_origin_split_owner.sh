#!/usr/bin/env bash
# Isolated PG17 only. Run through 20261231104000 before this script.
# The bootstrap role retains legacy DEFINERs. The migration owner has
# neither role membership nor BYPASSRLS. Discard the cluster afterwards.
set -euo pipefail
cd "$(dirname "$0")"
[[ ${A1_DISPOSABLE_DATABASE:-} == 1 && -n ${PGDATABASE:-} && ${PGHOST:-} == /*
   && ${PGHOST} != *,* && -z ${PGSERVICE:-} && -z ${PGHOSTADDR:-} ]] || exit 2
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
[[ $(db -c "select current_user='supabase_admin' and inet_server_addr() is null
  and current_setting('server_version_num')::int/10000=17 and not exists(select from amux.apps)
  and to_regclass('amux.app_api_origin_documents') is null
  and to_regprocedure('amux.fc_baseline(uuid,uuid,uuid,jsonb,text,jsonb)') is not null") == t ]] || exit 2

# Simulate the actual post-cutover order before installing the origin RPCs.
db -1 <<'SQL'
\i fixtures/app_api_b1_entrypoints.psql
\i ../manual/app-secret-cutover-functions.psql
update amux.app_environment_creation set enabled=true;
select pg_temp.cutover(true,pg_temp.secret_check_id());
create role teamclu_migration_owner nologin noinherit nobypassrls;
grant usage,create on schema amux to teamclu_migration_owner;
select format('alter table amux.%I owner to teamclu_migration_owner',t)
from unnest(array['apps','actors','app_environments','app_secrets','app_secret_mode',
 'app_environment_operations','app_environment_deployments','app_environment_gateways',
 'app_api_deploy_scopes','app_api_scoped_placements','app_api_environment_identities',
 'app_api_environment_edges','app_api_apig_rules','app_releases','app_environment_fc_state',
 'app_api_b1_receipts','app_release_archive_recoveries','app_api_operations','app_api_gateway_candidates',
 'app_api_environment_operations','app_api_document_publications','app_api_operation_versions',
 'app_api_stage_one_idempotency','app_api_jobs','app_api_key_jobs','app_api_scoped_key_jobs','app_api_stage_one_routes',
 'app_api_stage_one_route_callers','app_api_direct_routes','app_api_scoped_withdrawals',
 'app_api_withdrawal_queue',
 'app_api_documents','app_api_catalog_receipts','app_api_environments',
 'app_api_signing_keys','app_api_enrollments','app_lifecycle_operations',
 'app_api_scoped_origins','app_environment_migrations','app_environment_bindings',
 'app_api_apig_jobs','app_api_apig_services','app_api_apig_routes','app_api_apig_consumers',
 'app_api_apig_gateways','app_api_apig_versions','app_api_apig_exits']) t \gexec
select format('alter function %s owner to teamclu_migration_owner',oid::regprocedure)
from pg_proc where pronamespace='amux'::regnamespace and proname in
 ('app_api_b1_lock','app_api_b1_check','app_api_b1_material','app_api_b1_lock_edges',
  'app_api_b1_scope_allowed','app_api_b1_deployment','app_api_b1_record',
  'app_api_scoped_placement','app_api_resolve_environment_edge','app_api_b1_serving',
  'app_api_apig_delivery','app_api_apig_context','app_api_apig_qualifier','app_api_apig_claim','app_api_apig_next',
  'app_api_apig_material','app_api_apig_verified','app_api_apig_current','app_api_apig_finish') \gexec
grant execute on function amux.app_api_scoped_public_key(uuid,uuid,uuid),
 amux.app_api_scoped_binding(uuid,uuid,uuid,text),
 amux.app_api_lock_grant_pair(uuid,uuid,uuid,uuid,uuid),
 amux.app_api_catalog(uuid,text,uuid,uuid,jsonb),amux.app_api_stage_one_lock_admin(uuid,uuid),
 amux.is_environment_secret(uuid,text),amux.guard_scoped_secret(),
 amux.lock_environment_snapshots(uuid[],uuid[]),amux.read_environment_snapshot(uuid,uuid,uuid),
 amux.app_api_environment_admin(uuid,jsonb),amux.app_api_actor(uuid,uuid,text),
 amux.operation_fence(amux.app_environment_operations),amux.assert_environment_fence(uuid,uuid,uuid,bigint),
 amux.runtime_app(uuid,uuid),amux.app_api_lock_environment_edge(uuid),
 amux.app_api_apig_old_entries_clear(uuid),amux.app_api_apig_repair(uuid),
 amux.app_api_b1_recovery_valid(uuid,uuid,jsonb) to teamclu_migration_owner;
-- Lock the active member under FOR SHARE. Allow the
-- fixture team's membership check only, without permitting writes.
grant select,update(status) on amux.members to teamclu_migration_owner;
create policy b1_member on amux.members for select to teamclu_migration_owner
  using (id in (select id from amux.actors where team_id='00000000-0000-0010-0000-000000000001'));
create policy b1_lock_member on amux.members for update to teamclu_migration_owner
  using (id in (select id from amux.actors where team_id='00000000-0000-0010-0000-000000000001')) with check (false);
-- Discovery reads the current team link and locks the active Agent witness.
grant select(id,oid) on amux.teams to teamclu_migration_owner;
grant select(team_id,app_id) on amux.app_links to teamclu_migration_owner;
grant select,update(status) on amux.agents to teamclu_migration_owner;
create policy origin_team on amux.teams for select to teamclu_migration_owner
  using (id='00000000-0000-0010-0000-000000000001');
create policy origin_link on amux.app_links for select to teamclu_migration_owner
  using (team_id='00000000-0000-0010-0000-000000000001');
create policy origin_agent on amux.agents for select to teamclu_migration_owner
  using (id in (select id from amux.actors where team_id='00000000-0000-0010-0000-000000000001'));
create policy origin_lock_agent on amux.agents for update to teamclu_migration_owner
  using (id in (select id from amux.actors where team_id='00000000-0000-0010-0000-000000000001')) with check (false);
grant select on amux.environment_gateway_dependencies to teamclu_migration_owner;
grant references(app_id,id) on amux.app_api_documents to teamclu_migration_owner;
grant trigger on amux.app_api_document_publications to teamclu_migration_owner;
SQL
precheck=../manual/hangzhou-dev/app-api-origin-precheck.sql
if out=$(db -1 -c 'revoke execute on function amux.app_api_scoped_public_key(uuid,uuid,uuid) from teamclu_migration_owner' \
  -c 'set local role teamclu_migration_owner' -f "$precheck" -c rollback 2>&1) ||
  ! grep -Fq 'missing EXECUTE on amux.app_api_scoped_public_key' <<<"$out"; then
  echo "Expected a blocked legacy provider precheck: $out" >&2
  exit 1
fi
# An ACL check for SELECT alone misses the row lock used by app_api_actor.
if out=$(db -1 -c 'revoke update(status) on amux.agents from teamclu_migration_owner' \
  -c 'set local role teamclu_migration_owner' -f "$precheck" -c rollback 2>&1) ||
  ! grep -Fq 'missing row lock privilege on amux.agents' <<<"$out"; then
  echo "Expected a blocked Agent row lock precheck: $out" >&2
  exit 1
fi
db -1 -c 'set transaction read only' -c 'set local role teamclu_migration_owner' -f "$precheck"
for f in ../migrations/202612311{05000,10000,20000,21000,22000,23000,24000,25000,30000}_app_api_origin_*.sql; do
  db -1 -c 'set local role teamclu_migration_owner' -f "$f"
done
db -1 -c 'set local role teamclu_migration_owner' -f ../migrations/20261231131000_app_api_kong_retirement.sql
postcheck=../manual/hangzhou-dev/app-api-origin-postcheck.sql
if out=$(db -1 -c 'revoke execute on function amux.app_api_apig_next(uuid,text,integer) from service_role' \
  -c 'set local role teamclu_migration_owner' -f "$postcheck" -c rollback 2>&1) ||
  ! grep -Fq 'missing RPC or EXECUTE: app_api_apig_next' <<<"$out"; then
  echo "Expected a blocked legacy queue postcheck: $out" >&2
  exit 1
fi
db -1 -c 'set transaction read only' -c 'set local role teamclu_migration_owner' -f "$postcheck"
bash run.sh app_api_apig_retirement.sql app_api_origin_secret.sql app_api_origin_paths.sql app_api_origin_placement.sql app_api_origin_serving.sql app_api_origin_publication.sql \
  app_api_origin_binding.sql app_api_origin_acceptance.sql app_api_origin_caller_hosts.sql app_api_origin_status.sql app_api_kong_retirement.sql
