#!/usr/bin/env bash
# Disposable PG17 only, initially migrated through 20261231050000.
# The B1 harness checks the database identity and creates the split roles.
set -euo pipefail
cd "$(dirname "$0")"
bash app_api_b1_split_owner.sh
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }

# Model C1's additional prerequisites, retaining the old B1 entry owners
# and their RLS policies. No DBA grants or role changes in the migrations.
db -1 <<'SQL'
grant teamclu_migration_owner to teamclu_platform_admin with inherit false, set true, admin false;
select format('alter table amux.%I owner to teamclu_migration_owner', t)
from unnest(array['app_environment_drains','app_environment_runtime','app_environment_variables',
  'app_environment_cutovers','app_release_references','app_lifecycle_operations',
  'app_secret_mode','app_api_enrollments']) t \gexec
grant execute on function amux.begin_environment_release(uuid,uuid,uuid,jsonb),
  amux.environment_uninstall(text,jsonb) to teamclu_migration_owner;
SQL

as_owner() {
  db -1 -c 'set local session authorization teamclu_platform_admin' \
    -c 'set local role teamclu_migration_owner' -f "$1"
}
for f in ../migrations/2026123107*_app_fc_*.sql; do
  echo "Applying ${f##*/} as teamclu_migration_owner"
  as_owner "$f"
done
precheck=../manual/hangzhou-dev/app-api-apig-precheck.sql
# Missing diagnostics access must stop the batch before the first DDL.
# Keep the negative probe transactional, even if the check regresses.
if out=$(db -1 -c 'revoke select(app_id) on amux.app_api_operations from teamclu_migration_owner' \
    -c 'set local session authorization teamclu_platform_admin' -c 'set local role teamclu_migration_owner' \
    -f "$precheck" -c rollback 2>&1) || ! grep -Fq 'missing dependency or diagnostics access' <<<"$out"; then
  echo "Expected APIG diagnostics precheck failure: $out" >&2
  exit 1
fi
as_owner "$precheck"

for f in ../migrations/2026123109*_app_api_apig_*.sql; do
  echo "Applying ${f##*/} as teamclu_migration_owner"
  as_owner "$f"
done
# This historical stage ends before provider Origin Keys exist.
PSQL='psql -v pre_origin=1' bash run.sh app_api_apig*.sql
bash app_api_apig_race.sh
