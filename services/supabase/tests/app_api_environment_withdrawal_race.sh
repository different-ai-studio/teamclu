#!/usr/bin/env bash
# Commit only in a fresh disposable pgTAP DB. Two sessions deliberately
# establish a snapshot before a competing B1 admission or first ACK.
set -euo pipefail
[[ ${A1_DISPOSABLE_DATABASE:-} == 1 && -n ${PGDATABASE:-} ]] || exit 2
cd "$(dirname "$0")"
db() { psql -XqtA -v ON_ERROR_STOP=1 -v VERBOSITY=verbose "$@"; }
[[ $(db -c 'select not exists(select from amux.apps)') == t ]]
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkfifo "$scratch/owner"
{
  sed -n '1,/^select ok(amux.app_api_environment_edge_ready(.*original grant ready/p' app_api_environment_retirement.sql
  echo 'select * from finish();'
  echo 'commit;'
} | db >"$scratch/fixture"
if grep -q '^not ok' "$scratch/fixture"; then cat "$scratch/fixture"; exit 1; fi
stale_reader() {
  PGAPPNAME=withdraw_reader db <"$scratch/owner" >"$scratch/out" 2>"$scratch/error" &
  reader=$!
  exec 3>"$scratch/owner"
  echo "begin isolation level repeatable read; set local role service_role;
    set local statement_timeout='15s'; select pg_advisory_xact_lock(42614);" >&3
  for _ in {1..100}; do
    if [[ $(db -c "select exists(select from pg_locks l join pg_stat_activity s using(pid)
      where s.application_name='withdraw_reader' and l.locktype='advisory' and l.objid=42614 and granted)") == t ]]; then return; fi
    sleep 0.05
  done
  exit 1
}
failed=0
expect_retry() {
  echo "$1 rollback;" >&3
  exec 3>&-
  if wait "$reader" || ! grep -q '40001' "$scratch/error"; then
    echo "not ok - $2 was not fenced"; cat "$scratch/error"; failed=1
  else
    echo "ok - $2 must retry with a fresh snapshot"
  fi
}
IFS='|' read -r app env gateway < <(db -c "select app_id,app_environment_id,environment_id
  from amux.app_api_environment_identities where key_id='test'")
stale_reader
op=$(db -c "select amux.environment_operation('00000000-0000-0010-0000-000000000201','$app','$env','begin',
  jsonb_build_object('kind','undeploy','idempotencyKey','off','expectedRevision',
    amux.environment_operation('00000000-0000-0010-0000-000000000201','$app','$env','read','{}')->>'revision'))->>'operationId'")
expect_retry "insert into amux.app_secrets(app_id,app_environment_id,kind,ciphertext,encryption_version)
  values('$app','$env','app_api_caller:$gateway:$app:v1','late',2);" 'late direct issuance'
IFS='|' read -r a b < <(db -c "select p->0,p->1 from amux.app_api_withdrawal_challenges('$op') p")
stale_reader
[[ $(db -c "select amux.app_api_confirm_withdrawal('$a')") == t ]]
expect_retry "select amux.app_api_confirm_withdrawal('$b');" 'concurrent ACK'
[[ $(db -c "select amux.app_api_confirm_withdrawal('$b')") == t ]]
[[ $(db -c "select activation_retry_at is null from amux.app_environment_operations where id='$op'") == t ]]
exit "$failed"
