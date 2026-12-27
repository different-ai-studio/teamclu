#!/usr/bin/env bash
# Requires the migrated, disposable pgTAP database used by tests/run.sh.
# Example inside a fresh isolated fixture: A1_DISPOSABLE_DATABASE=1 bash app_environment_fence_race.sh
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
# Share the synthetic organization, user, apps and mapping with the transactional test.
sed -n '/^\\set org /,/^-- End race fixture/p' app_environment_fence.test.sql | db
app=00000000-0000-0000-00a1-000000000005
env=$(db -c "select amux.initial_app_environment('$app')")
[[ "$env" =~ ^[0-9a-f-]{36}$ ]]

# Keep the owner transaction open until the second session is demonstrably
# blocked by it. No assumptions about which process the OS schedules first.
mkfifo "$scratch/owner"
PGAPPNAME=a1_fence_owner db < "$scratch/owner" > "$scratch/owner.log" &
owner=$!
exec 3>"$scratch/owner"
printf '%s\n' "begin; select amux.reserve_environment_deploy('$app','$env',null,'winner',gen_random_uuid()); select pg_advisory_xact_lock(16711);" >&3
await_condition() {
  for _ in {1..100}; do
    if [[ $(db -c "$1") = t ]]; then return 0; fi
    sleep 0.05
  done
  echo 'Expected lock condition did not occur' >&2
  return 1
}
await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid) where s.application_name='a1_fence_owner' and l.locktype='advisory' and l.objid=16711 and granted)"
PGAPPNAME=a1_fence_waiter db 3>&- > "$scratch/waiter.log" <<SQL &
begin;
set local statement_timeout='30s';
select no_plan();
select throws_ok(\$\$select amux.reserve_environment_deploy('$app','$env',null,'loser',gen_random_uuid())\$\$,
 '55000','lifecycle_conflict','second connection sees winning reservation');
select is((select count(*) from amux.app_lifecycle_operations where app_id='$app'),1::bigint,'no second operation');
select is((select generation from amux.app_environments where id='$env'),1::bigint,'one generation');
select * from finish();
rollback;
SQL
waiter=$!
await_condition "select exists(select from pg_stat_activity w join pg_stat_activity o on o.pid=any(pg_blocking_pids(w.pid)) where w.application_name='a1_fence_waiter' and o.application_name='a1_fence_owner')"
echo 'commit;' >&3
exec 3>&-
wait "$owner"
wait "$waiter"
cat "$scratch/waiter.log"
[[ $(grep -c '^ok ' "$scratch/waiter.log") = 3 ]]
