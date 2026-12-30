#!/usr/bin/env bash
# Local disposable PG17 with B2 and 4B.3 installed, before the B1.API migration.
# The roles and ownership changes are cluster-local. Discard the cluster afterwards.
set -euo pipefail
cd "$(dirname "$0")"
[[ ${A1_DISPOSABLE_DATABASE:-} == 1 && -n ${PGDATABASE:-} && ${PGHOST:-} == /*
   && ${PGHOST} != *,* && -z ${PGSERVICE:-} && -z ${PGHOSTADDR:-} ]] || exit 2
unset PSQL
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
[[ $(db -c "select current_user='supabase_admin' and inet_server_addr() is null
  and current_setting('server_version_num')::int/10000=17 and not exists(select from amux.apps)
  and to_regprocedure('amux.require_environment_release()') is not null
  and to_regclass('amux.app_api_scoped_placements') is not null
  and to_regclass('amux.app_api_deploy_scopes') is null") == t ]] || exit 2
manual=../manual/hangzhou-dev
install=$manual/app-api-b1-entrypoints.sql
restore=$manual/app-api-b1-restore.sql
postcheck=$manual/app-api-b1-postcheck.sql
scope=../migrations/20261231060000_app_api_b1_scope.sql
ack=../migrations/20261231060100_app_api_b1_ack.sql
for file in "$install" "$restore" "$postcheck" "$scope" "$ack"; do
  [[ -s $file ]] || { echo "Missing reviewed SQL: $file" >&2; exit 1; }
done

reject() {
  local message=$1 out
  shift
  if out=$(db -1 "$@" -c rollback 2>&1) || ! grep -Fq "$message" <<<"$out"; then
    echo "Expected rejection ($message): $out" >&2
    exit 1
  fi
}
old='set local role teamclu_platform_admin'
new='set local role teamclu_migration_owner'
db -1 <<'SQL'
create role teamclu_platform_admin nologin noinherit nobypassrls;
create role teamclu_migration_owner nologin noinherit nobypassrls;
grant usage on schema amux to teamclu_platform_admin,teamclu_migration_owner;
grant create on schema amux to teamclu_migration_owner;
alter function amux.environment_operation(uuid,uuid,uuid,text,jsonb) owner to teamclu_platform_admin;
-- 4B.2 and 4B.3 objects were created by the migration owner on Dev.
alter function amux.api_retirement_guard() owner to teamclu_migration_owner;
alter function amux.assert_environment_fence(uuid,uuid,uuid,bigint) owner to teamclu_platform_admin;
grant execute on function amux.assert_initial_environment_fence(uuid,uuid,uuid,bigint),
  amux.bind_environment_result(uuid,bigint,amux.apps,jsonb),
  amux.operation_fence(amux.app_environment_operations) to teamclu_platform_admin;
grant execute on function amux.read_environment_snapshot(uuid,uuid,uuid)
  to teamclu_platform_admin,teamclu_migration_owner;
-- B2 calls the original environment_operation as the migration owner.
grant execute on function amux.environment_operation(uuid,uuid,uuid,text,jsonb),
  amux.assert_environment_fence(uuid,uuid,uuid,bigint),
  amux.operation_fence(amux.app_environment_operations),amux.app_api_lock_environment_edge(uuid),
  amux.app_api_actor(uuid,uuid,text),amux.app_api_environment_admin(uuid,jsonb),amux.app_api_environment_edge_ready(uuid),
  amux.app_api_scoped_origin(uuid,uuid,uuid),amux.app_api_scoped_public_key(uuid,uuid,uuid),
  amux.runtime_app(uuid,uuid) to teamclu_migration_owner;
grant execute on function amux.lock_environment_snapshots(uuid[],uuid[]),
  amux.app_api_resolve_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text),
  amux.app_api_scoped_binding(uuid,uuid,uuid,text),
  amux.app_api_scoped_placement(uuid,uuid,uuid,uuid,uuid,uuid,text,text),
  amux.app_api_bootstrap_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid[],uuid[]),
  amux.app_api_revoke_environment_edge(uuid,uuid),
  amux.app_api_prepare_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text,jsonb,uuid),
  amux.app_api_issue_environment_caller(uuid,uuid,uuid,bigint,uuid,uuid,text)
  to teamclu_migration_owner;
grant select on amux.environment_gateway_dependencies to teamclu_platform_admin,teamclu_migration_owner;

-- Model the actual table-owner path for the helpers. The old definer can
-- only access the synthetic team's legacy data and never the scoped tables.
select format('alter table %s owner to teamclu_migration_owner',oid::regclass)
from pg_class where relnamespace='amux'::regnamespace and relkind in ('r','p')
 and relname in ('apps','app_environments','app_environment_operations','app_environment_deployments',
   'app_environment_gateways','app_environment_registrations','app_api_scoped_placements',
   'app_api_environment_identities','app_api_environment_edges','app_api_identity_retirements',
   'actors','app_secrets','app_releases','app_release_archive_recoveries','app_environment_bindings',
   'app_environment_migrations','app_api_scoped_origins','app_api_environments','app_api_gateway_releases',
   'app_api_callers','app_api_stage_one_routes','app_api_jobs','app_api_scoped_observations','app_api_environment_edge_attempts',
   'app_api_withdrawal_queue','app_api_environment_edge_audit','app_api_scoped_key_jobs','app_api_scoped_withdrawals') order by oid \gexec
-- Model the two existing readable columns needed by legacy APIG diagnostics.
-- Keep the original table owner and confine the fixture policy to its team.
grant select(id,app_id) on amux.app_api_operations to teamclu_migration_owner;
create policy apig_operation_read on amux.app_api_operations for select to teamclu_migration_owner
  using (app_id in (select id from amux.apps where team_id='00000000-0000-0010-0000-000000000001'));
-- app_api_actor checks the active member under FOR SHARE. Allow the
-- fixture team's membership check only, without permitting writes.
grant select,update(status) on amux.members to teamclu_migration_owner;
create policy b1_member on amux.members for select to teamclu_migration_owner
  using (id in (select id from amux.actors where team_id='00000000-0000-0010-0000-000000000001'));
create policy b1_lock_member on amux.members for update to teamclu_migration_owner
  using (id in (select id from amux.actors where team_id='00000000-0000-0010-0000-000000000001')) with check (false);
grant delete on amux.app_environment_variables to teamclu_platform_admin;
grant select on amux.actors,amux.app_environment_drains,amux.app_lifecycle_operations,
  amux.app_environment_gateways to teamclu_platform_admin;
grant select,update on amux.apps,amux.app_secret_mode,amux.app_environment_runtime,
  amux.app_environments to teamclu_platform_admin;
grant select,insert,update on amux.app_environment_deployments,amux.app_environment_operations,
  amux.app_environment_variables to teamclu_platform_admin;
create policy b1_team on amux.apps to teamclu_platform_admin using (team_id='00000000-0000-0010-0000-000000000001');
create policy b1_team on amux.actors to teamclu_platform_admin using (team_id='00000000-0000-0010-0000-000000000001');
create policy b1_enabled on amux.app_secret_mode to teamclu_platform_admin using (singleton and enabled);
select format('create policy b1_app on amux.%I to teamclu_platform_admin using (app_id in (select id from amux.apps))',t)
from unnest(array['app_environment_drains','app_lifecycle_operations','app_environment_gateways',
 'app_environments','app_environment_operations','app_environment_variables']) t \gexec
select format('create policy b1_environment on amux.%I to teamclu_platform_admin using (environment_id in (select id from amux.app_environments))',t)
from unnest(array['app_environment_runtime','app_environment_deployments']) t \gexec
SQL

# Verify PostgreSQL itself refuses replacement by either identity outside
# the DDL window, independently of our own guard. Roll back even if accepted.
replace_probe='create or replace function amux.assert_environment_fence(p_app uuid,p_environment uuid,p_op uuid,p_generation bigint)
  returns void language plpgsql security definer set search_path=pg_catalog as $$ begin return; end $$;'
reject 'must be owner' -c "$new" -c "$replace_probe"
reject 'permission denied for schema amux' -c "$old" -c "$replace_probe"
# Pin the local predecessor to the filesystem, never to the observed ledger.
# Dev has historical rows outside the repository and uses its own manifest.
precheck=$manual/app-api-b1-precheck.sql
mapfile -t before < <(cd ../migrations; printf '%s\n' *.sql | LC_ALL=C sort | LC_ALL=C awk '$0 < "20261231060000_"')
digest=$(printf '%s\n' "${before[@]}" | head -c -1 | md5sum | cut -d' ' -f1)
check_before() {
  db -1 -v predecessor_count="${#before[@]}" -v predecessor_md5="$digest" "$@" -f "$precheck" -c rollback
}
baseline=$(check_before)
[[ -z $baseline ]]
# Hangzhou's runner has an existing SET-only path. Do not make its
# privileges available to the old DEFINER without an explicit role switch.
runner_role='grant teamclu_migration_owner to teamclu_platform_admin with inherit false, set true, admin false'
runner_check=$(check_before -c "$runner_role")
[[ -z $runner_check ]]
[[ $(check_before -c 'grant teamclu_migration_owner to teamclu_platform_admin with inherit true') == *'closed DDL window'* ]]
[[ $(check_before -c 'grant teamclu_platform_admin to teamclu_migration_owner with inherit false') == *'closed DDL window'* ]]
[[ $(check_before -c 'drop policy b1_app on amux.app_environment_operations') == 'legacy RLS app_environment_operations' ]]
[[ $(check_before -c 'alter table amux.app_api_environment_edges force row level security') == *'DDL visibility app_api_environment_edges'* ]]
[[ $(check_before -c 'alter table amux.app_api_environment_edges disable row level security') == 'scoped RLS app_api_environment_edges' ]]
[[ $(check_before -c 'revoke update on amux.app_environment_operations from teamclu_platform_admin') == 'legacy RLS app_environment_operations' ]]
[[ $(check_before -c 'revoke select on amux.environment_gateway_dependencies from teamclu_platform_admin') == 'legacy gateway view' ]]
[[ $(check_before -c 'revoke execute on function amux.bind_environment_result(uuid,bigint,amux.apps,jsonb) from teamclu_platform_admin') == 'legacy execute amux.bind_environment_result('* ]]
[[ $(check_before -c "delete from _selfhost.schema_migrations where filename='${before[0]}'") == ledger* ]]
[[ $(check_before -c "update _selfhost.schema_migrations set filename='different.sql' where filename='${before[0]}'") == ledger* ]]
[[ $(check_before -c "$replace_probe") == 'entry amux.assert_environment_fence('* ]]
[[ $(check_before -c "alter function amux.environment_operation(uuid,uuid,uuid,text,jsonb) owner to teamclu_migration_owner") == 'entry amux.environment_operation('* ]]
[[ $(check_before -c 'revoke execute on function amux.app_api_actor(uuid,uuid,text) from teamclu_migration_owner') == 'execute amux.app_api_actor('* ]]
for dependency in 'execute on function amux.lock_environment_snapshots(uuid[],uuid[])' \
  'execute on function amux.read_environment_snapshot(uuid,uuid,uuid)' \
  'execute on function amux.app_api_resolve_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text)' \
  'execute on function amux.app_api_scoped_binding(uuid,uuid,uuid,text)' \
  'select on amux.environment_gateway_dependencies'; do
  reject b1_scope_precheck -c "revoke $dependency from teamclu_migration_owner" -c "$new" -f "$scope"
done
reject b1_scope_precheck -c 'alter table amux.app_api_environment_edges force row level security' -c "$new" -f "$scope"
reject b1_ack_owner_precheck -c "alter table amux.app_api_scoped_withdrawals force row level security" -c "$new" -f "$scope" -f "$ack"
status=../migrations/20261231060200_app_api_b1_status.sql
for dependency in 'execute on function amux.assert_environment_fence(uuid,uuid,uuid,bigint)' \
  'execute on function amux.operation_fence(amux.app_environment_operations)' \
  'execute on function amux.app_api_actor(uuid,uuid,text)' 'select on amux.members'; do
  reject b1_runtime_precheck -c "revoke $dependency from teamclu_migration_owner" -c "$new" -f "$scope" -f "$ack" -f "$status"
done
db -1 -c "$new" -f "$scope" -f "$ack" -f "$status" \
  -f ../migrations/20261231060300_app_api_b1_deployment.sql -f ../migrations/20261231060400_app_api_b1_serving.sql
reject b1_owner_precheck -c "$old" -f "$install"
reject b1_owner_precheck -c "$new" -f "$install"

# Each negative case is rolled back, including its temporary CREATE grant.
window='grant create on schema amux to teamclu_platform_admin'
close='revoke create on schema amux from teamclu_platform_admin'
for helper in 'app_api_b1_record(uuid,jsonb)' 'app_api_b1_lock(uuid,uuid)' 'app_api_b1_scope_allowed(uuid,uuid,text,uuid)' \
  'app_api_b1_scope_allowed(uuid,uuid,text,uuid,text)'; do
  reject b1_owner_precheck -c "$window" -c "revoke execute on function amux.$helper from teamclu_platform_admin" \
    -c "$old" -f "$install"
done
reject b1_definition_mismatch -c "$window" -c "$old" -c "$replace_probe" -f "$install"

# Reopen only for each atomic swap. Check the digest and the closed window
# from a separate backend before continuing. A second install is drift.
swap() {
  db -1 -c "$window" -c "$old" -f "$1" -c 'reset role' -c "$close"
  [[ $(db -c "select not has_schema_privilege('teamclu_platform_admin','amux','create')") == t ]]
}
swap "$install"
db -f "$postcheck"
reject b1_definition_mismatch -c "$window" -c "$old" -f "$install"
reject b1_owner_precheck -c "$old" -f "$restore"
swap "$restore"
reject b1_definition_mismatch -c "$window" -c "$old" -f "$restore"
swap "$install"
db -f "$postcheck"
reject b1_guard_postcheck -c 'alter table amux.app_environment_operations disable trigger b1_require_ack' -f "$postcheck"
db -1 -c "$runner_role" -f "$postcheck" -c rollback >/dev/null
reject b1_owner_postcheck -c 'grant teamclu_migration_owner to teamclu_platform_admin with inherit false, set true, admin true' -f "$postcheck"
reject b1_owner_postcheck -c "$window" -f "$postcheck"
reject b1_function_postcheck -c 'grant execute on function amux.environment_operation(uuid,uuid,uuid,text,jsonb) to teamclu_migration_owner with grant option' -f "$postcheck"
reject b1_function_postcheck -c 'grant execute on function amux.app_api_b1_lock(uuid,uuid) to service_role' -f "$postcheck"
reject b1_scope_postcheck -c 'alter table amux.app_api_deploy_scopes disable row level security' -f "$postcheck"
reject b1_scope_postcheck -c 'grant select on amux.app_api_deploy_scopes to teamclu_platform_admin' -f "$postcheck"
reject b1_scope_postcheck -c 'alter table amux.app_api_scoped_withdrawals force row level security' -f "$postcheck"
reject b1_legacy_postcheck -c 'drop policy b1_app on amux.app_environment_operations' -f "$postcheck"
for table in app_api_deploy_scopes app_api_environment_edges app_api_environment_identities; do
  reject "permission denied for table $table" -c "$old" -c "select 1 from amux.$table limit 1"
done
bash run.sh app_api_b1_status.sql app_api_b1_serving.sql app_api_b1_admission.sql app_api_b1_fences.sql app_api_b1_retire.sql \
  app_environment_b1_operations.test.sql app_environment_b1_management.test.sql \
  app_environment_b1_recycle.test.sql app_environment_release_fence.test.sql
