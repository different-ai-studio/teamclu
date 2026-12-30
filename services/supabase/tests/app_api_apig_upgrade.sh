#!/usr/bin/env bash
# Disposable PG17 only. Start with the pre-APIG dev migrations applied.
# Fixtures and the forward migrations commit. Discard this cluster afterwards.
set -euo pipefail
cd "$(dirname "$0")"
[[ ${A1_DISPOSABLE_DATABASE:-} == 1 && ${PGDATABASE:-} == postgres &&
   ${PGHOST:-} == /* && $PGHOST != *,* && -z ${PGHOSTADDR:-} && -z ${PGSERVICE:-} ]] || exit 2
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
[[ $(db -c "select current_user='supabase_admin' and inet_server_addr() is null
  and current_setting('server_version_num')::int/10000=17 and not exists(select from amux.apps)
  and to_regclass('amux.app_api_apig_jobs') is null") == t ]] || exit 2
# Compare all predecessor filenames. A matching last C1 file alone can
# hide a missing dependency or a partially applied APIG batch.
ledger() { db -c 'select filename from _selfhost.schema_migrations order by filename collate "C"'; }
predecessor=$(cd ../migrations; printf '%s\n' *.sql | LC_ALL=C sort | LC_ALL=C awk '$0 < "20261231090000_"')
[[ $(ledger) == "$predecessor" ]] || exit 2
db -1 <<'SQL' >/dev/null
\i fixtures/app_api_1b.sql
select pg_temp.enroll('provider','p')#>>'{provider,state}';
insert into amux.app_api_writer_scope values(session_user,:'env');
select app_api_writer.app_api_key_claim('writer',30) job \gset
select app_api_writer.app_api_key_complete((:'job'::jsonb->>'jobId')::uuid,(:'job'::jsonb->>'lease')::uuid,
 E'-----BEGIN PUBLIC KEY-----\nU1BLSQ==\n-----END PUBLIC KEY-----\n',repeat('w',43));
\i fixtures/app_api_confirm.sql
select pg_temp.confirm(null,'unverified');
\i fixtures/app_api_deploy.sql
\i fixtures/app_api_grant_route.sql
select pg_temp.grant_route(0,'on',array[:'a'::uuid])->>'state';
select pg_temp.grant_route(1,'off',array[:'a'::uuid],false)->>'state';
insert into amux.app_api_environments(name) values('secondary') returning id gw2 \gset
select (amux.app_api_ensure_caller(:'gw2',:'a','legacy','other')).id cid2 \gset
SQL
[[ $(db -c "select count(distinct environment_id) from amux.app_api_callers
  where app_id='00000000-0000-0010-0000-000000000011'") == 2 ]]
[[ $(db -c 'select count(*) from amux.app_api_stage_one_routes where not enabled') == 1 ]]
[[ $(db -c 'select count(*) from amux.app_api_stage_one_deploy_receipts') == 2 ]]

snapshot() {
  local t
  for t in app_api_callers app_secrets app_api_stage_one_routes app_api_stage_one_route_callers \
           app_api_stage_one_deploy_receipts app_api_audit_events app_api_jobs app_api_signing_keys; do
    # The origin rollout adds two nullable columns. Compare all existing fields.
    local row='to_jsonb(r)'
    if [[ $t == app_secrets ]]; then
      row="(to_jsonb(r)-'previous_origin_revision'-'previous_origin_ciphertext')"
    fi
    db -c "select '$t',count(*),md5(string_agg($row::text,',' order by $row::text)) from amux.$t r" || return 1
  done
}
before=$(snapshot)
batch=$(mktemp -d)
trap 'rm -rf -- "$batch"' EXIT
cp ../migrations/20261231090000_app_api_apig_bindings.sql \
   ../migrations/20261231090100_app_api_apig_reconcile.sql \
   ../migrations/20261231090200_app_api_apig_management.sql \
   ../migrations/20261231090300_app_api_apig_lifecycle.sql \
   ../migrations/20261231090400_app_api_apig_retirement.sql \
   ../migrations/20261231090500_app_api_apig_diagnostics.sql "$batch/"
expected=$(printf '%s\n' "$predecessor"; cd "$batch"; printf '%s\n' *.sql | LC_ALL=C sort)
for run in 1 2; do
  APPLY_SEED=false MIGRATIONS_DIR="$batch" bash ../../../deploy/self-host/init/apply-migrations.sh >/dev/null
  after=$(snapshot)
  [[ "$before" == "$after" ]]
  [[ $(ledger) == "$expected" ]]
  [[ $(db -c 'select count(*) from amux.app_api_apig_jobs') == 0 ]]
  [[ $(db -c "select count(distinct gateway_environment_id) from amux.app_api_apig_legacy
    where kind='caller' and difference='unresolved_initial_environment' and app_environment_id is null") == 2 ]]
  [[ $(db -c "select count(*) from amux.app_api_apig_legacy where kind='route' and not enabled") == 1 ]]
done
echo 'PASS two gateways, disabled grant, receipts, eight legacy snapshots and idempotent upgrade'

# Exercise the same existing bindings through the C1 follow-ups and origin rollout.
# Run each phase twice. Compare file names, not just ledger counts.
for phase in c1 origin; do
  if [[ $phase == c1 ]]; then
    cp ../migrations/2026123110[1-4]000_*.sql "$batch/"
  else
    cp ../migrations/202612311*_app_api_origin_*.sql ../migrations/20261231131000_app_api_kong_retirement.sql "$batch/"
  fi
  expected=$(printf '%s\n' "$predecessor"; cd "$batch"; printf '%s\n' *.sql | LC_ALL=C sort)
  for run in 1 2; do
    APPLY_SEED=false MIGRATIONS_DIR="$batch" bash ../../../deploy/self-host/init/apply-migrations.sh >/dev/null
    [[ $(ledger) == "$expected" ]]
    after=$(snapshot)
    [[ "$before" == "$after" ]]
    [[ $(db -c 'select count(*) from amux.app_api_apig_jobs') == 0 ]]
  done
done
[[ $(db -c 'select count(*) from amux.app_api_environments where kong_retired_at is not null') == 0 ]]
[[ $(db -c 'select count(*) from amux.app_api_origin_checks') == 0 ]]
[[ $(db -c 'select count(*) from amux.app_secrets where previous_origin_revision is not null or previous_origin_ciphertext is not null') == 0 ]]
echo 'PASS C1 and origin upgrade preserves historical bindings without enrollment'
