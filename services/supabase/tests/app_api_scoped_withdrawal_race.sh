#!/usr/bin/env bash
# Commits the synthetic A2 cutover. Discard this database after the race.
set -euo pipefail
[[ ${A1_DISPOSABLE_DATABASE:-} == 1 && -n ${PGDATABASE:-} ]] || exit 2
cd "$(dirname "$0")"
db() { psql -XqtA -v ON_ERROR_STOP=1 -v VERBOSITY=sqlstate "$@"; }
[[ $(db -c 'select not exists(select from amux.apps)') == t ]]
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkfifo "$scratch/owner"

# Stop at the first published, unacknowledged caller challenge.
{
  sed '/^select amux.app_api_scoped_withdrawal_challenges(.* caller_proof,/,$d' app_api_scoped_withdrawal.sql
  echo 'select * from finish();'
  echo 'update amux.app_api_withdrawal_queue set due_at=now();'
  echo 'commit;'
} | db >"$scratch/fixture"
if grep -q '^not ok' "$scratch/fixture"; then cat "$scratch/fixture"; exit 1; fi
IFS='|' read -r op gateway proof < <(db -c "
  select operation_id,gateway_environment_id,
    amux.app_api_scoped_withdrawal_challenges(operation_id,gateway_environment_id)->0
  from amux.app_api_scoped_withdrawals where role='caller'")
claim="select * from amux.app_api_pending_withdrawals('$gateway',1);"
ack="select amux.app_api_confirm_scoped_withdrawal(:'proof',clock_timestamp());"
compete() {
  db -v proof="$proof" <<<"set statement_timeout='5s'; set role service_role; $1"
}
hold() {
  PGAPPNAME=scoped_owner db -v proof="$proof" <"$scratch/owner" >"$scratch/result" &
  owner=$!
  exec 3>"$scratch/owner"
  echo "begin; set local idle_in_transaction_session_timeout='15s'; set local role service_role;
    $1 select pg_advisory_xact_lock(42615);" >&3
  for _ in {1..100}; do
    if [[ $(db -c "select exists(select from pg_locks l join pg_stat_activity s using(pid)
      where s.application_name='scoped_owner' and l.locktype='advisory' and l.objid=42615 and granted)") == t ]]; then
      return
    fi
    sleep 0.05
  done
  echo 'Timed out waiting for scoped owner' >&2
  exit 1
}
release() {
  echo "$1;" >&3
  exec 3>&-
  wait "$owner"
  [[ $(<"$scratch/result") == "$2" ]]
}

hold "$claim"
compete "$claim" >"$scratch/skipped"
[[ ! -s "$scratch/skipped" ]]
release rollback "$op"
[[ $(compete "$claim") == "$op" ]]
echo 'ok - concurrent poll skips locked work and reclaims it after rollback'

hold "$ack"
if compete "$ack" 2>"$scratch/conflict"; then exit 1; fi
grep -q '55P03' "$scratch/conflict"
release commit t
[[ $(compete "$ack") == f ]]
[[ $(db -c "select activation_retry_at='infinity' and
  (select count(*)=1 and bool_and(gateway_environment_id<>'$gateway')
   from amux.app_api_withdrawal_queue where operation_id='$op')
  from amux.app_environment_operations where id='$op'") == t ]]
echo 'ok - competing ACK is fenced, replay rejected and sibling withdrawal still pending'
