#!/usr/bin/env bash
# Requires the migrated, disposable pgTAP database used by tests/run.sh.
# Example inside a fresh isolated fixture: A1_DISPOSABLE_DATABASE=1 bash app_environment_b1_recycle_race.sh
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
sed -n '/^-- B1 race fixture/,/^-- End B1 race fixture/p' app_environment_b1_recycle.test.sql | db
app=00000000-0000-0010-0000-000000000011
user=00000000-0000-0010-0000-000000000201
target=$(db -c "select id from amux.app_environments where app_id='$app' and name='test'")
rpc="amux.environment_recycle('$user','$app','$target'"
receipt=$(db -c "select $rpc,'delete','{}')")
await_condition() {
  for _ in {1..100}; do
    if [[ $(db -c "$1") = t ]]; then return 0; fi
    sleep 0.05
  done
  echo 'Expected lock condition did not occur' >&2
  return 1
}
mkfifo "$scratch/owner"
PGAPPNAME=recycle_owner db < "$scratch/owner" > "$scratch/owner.log" &
owner=$!
exec 3>"$scratch/owner"
echo "begin; select $rpc,'purge','$receipt'); select pg_advisory_xact_lock(16713);" >&3
await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid) where s.application_name='recycle_owner' and l.locktype='advisory' and l.objid=16713 and granted)"
PGAPPNAME=recycle_waiter db 3>&- > "$scratch/waiter.log" <<SQL &
begin;
set local statement_timeout='30s';
select no_plan();
select throws_ok(\$\$select $rpc,'restore','{}')\$\$,'PT409',null,'restore cannot steal confirmed purge');
select is((select lifecycle from amux.app_environments where id='$target'),'purging','purge owns target');
select * from finish();
rollback;
SQL
waiter=$!
await_condition "select exists(select from pg_stat_activity w join pg_stat_activity o on o.pid=any(pg_blocking_pids(w.pid)) where w.application_name='recycle_waiter' and o.application_name='recycle_owner')"
echo 'commit;' >&3
exec 3>&-
wait "$owner"
wait "$waiter"
cat "$scratch/waiter.log"
[[ $(grep -c '^ok ' "$scratch/waiter.log") = 2 ]]
