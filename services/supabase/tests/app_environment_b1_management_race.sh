#!/usr/bin/env bash
# Requires the migrated, disposable pgTAP database used by tests/run.sh.
# Example inside a fresh isolated fixture: A1_DISPOSABLE_DATABASE=1 bash app_environment_b1_management_race.sh
# Two sessions must see committed fixture rows. Destroy the scratch DB after the run.
set -euo pipefail
if [[ "${A1_DISPOSABLE_DATABASE:-}" != 1 || -z "${PGDATABASE:-}" ]]; then
  echo 'Set A1_DISPOSABLE_DATABASE=1 and PGDATABASE only in an isolated disposable test database.' >&2
  exit 2
fi
cd "$(dirname "$0")"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
# Reuse the two-environment fixture, committing it before the race.
{ sed -n '1,/^select pg_temp.manage(.*finish.*result/p' app_environment_b1_management.test.sql
  echo 'commit;'
} | db
app=00000000-0000-0010-0000-000000000011
admin=00000000-0000-0010-0000-000000000201
manage="amux.manage_app_environment('$admin','$app'"
# Keep the owner transaction open until the second session is demonstrably
# blocked by it. No assumptions about which process the OS schedules first.
await_condition() {
  for _ in {1..100}; do
    if [[ $(db -c "$1") = t ]]; then return 0; fi
    sleep 0.05
  done
  echo 'Expected lock condition did not occur' >&2
  return 1
}
run_race() {
  local winner_sql=$1 expected=$2
  cat > "$scratch/assertions.sql"
  PGAPPNAME=b1_management_owner db < "$scratch/owner" > "$scratch/owner.log" 3>&- &
  owner=$!
  exec 3>"$scratch/owner"
  echo "begin; $winner_sql select pg_advisory_xact_lock(16711);" >&3
await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid) where s.application_name='b1_management_owner' and l.locktype='advisory' and l.objid=16711 and granted)"
PGAPPNAME=b1_management_waiter db 3>&- > "$scratch/waiter.log" <<SQL &
begin;
set local statement_timeout='30s';
select no_plan();
\i $scratch/assertions.sql
select * from finish();
rollback;
SQL
waiter=$!
await_condition "select exists(select from pg_stat_activity w join pg_stat_activity o on o.pid=any(pg_blocking_pids(w.pid)) where w.application_name='b1_management_waiter' and o.application_name='b1_management_owner')"
echo 'commit;' >&3
exec 3>&-
wait "$owner"
wait "$waiter"
cat "$scratch/waiter.log"
  [[ $(grep -c '^ok ' "$scratch/waiter.log") = "$expected" ]]
  ! grep -q '^not ok' "$scratch/waiter.log"
}
mkfifo "$scratch/owner"
ticket=$(db -c "select $manage,'reserve',jsonb_build_object('name','winner','branch','dev','idempotencyKey','winner','createFromSha',repeat('a',40)))")
run_race "select $manage,'claim','$ticket');" 3 <<SQL
select throws_ok(\$\$select $manage,'cancel','$ticket')\$\$,
 'PT409','registration_conflict','late pending read failure cannot cancel a concurrent claim');
select throws_ok(\$\$select $manage,'claim','$ticket')\$\$,
 'PT409','registration_conflict','only one writer gets the claim');
select is((select state from amux.app_environment_registrations where app_id='$app' and request_key='winner'),'sending','winner still owns Git work');
SQL
run_race "select $manage,'finish','$ticket');" 3 <<SQL
select throws_ok(\$\$select $manage,'reserve','{"name":"loser","branch":"main","idempotencyKey":"loser"}')\$\$,
 'PT409','registration_conflict','second connection sees final slot taken');
select is((select count(*) from amux.app_environments where app_id='$app'),3::bigint,'exactly three environments');
select is((select count(*) from amux.app_environment_registrations where app_id='$app' and state<>'complete'),0::bigint,'no pending loser');
SQL
