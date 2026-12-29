#!/usr/bin/env bash
# Commits the synthetic fixture. Discard this database after the race.
set -euo pipefail
[[ ${A1_DISPOSABLE_DATABASE:-} == 1 && -n ${PGDATABASE:-} ]] || exit 2
cd "$(dirname "$0")"
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
[[ $(db -c 'select not exists(select from amux.apps)') == t ]]
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkfifo "$scratch/owner"
# Pause immediately before B1 finish, with both ACKs committed.
{
  sed -n '1,/^select amux.environment_uninstall(.*lease .*gset/p' app_api_environment_retirement.sql
  echo 'select * from finish();'
  echo 'commit;'
} | db >"$scratch/fixture"
if grep -q '^not ok' "$scratch/fixture"; then cat "$scratch/fixture"; exit 1; fi
await_condition() {
  for _ in {1..120}; do
    if [[ $(db -c "$1") == t ]]; then return 0; fi
    sleep 0.05
  done
  echo "Timed out waiting for $1" >&2
  return 1
}
IFS='|' read -r app env gateway gen lease proof < <(db -c "
  select r.app_id,r.app_environment_id,r.gateway_environment_id,r.generation,
    amux.operation_fence(o)||jsonb_build_object('owner',o.snapshot->'owner'),
    amux.app_api_withdrawal_challenges(o.id)->0
  from amux.app_api_identity_retirements r join amux.app_environment_operations o on o.id=r.operation_id
  where r.role='caller' and r.retired_at is null")
PGAPPNAME=retire_owner db -v lease="$lease" <"$scratch/owner" >"$scratch/result" &
owner=$!
exec 3>"$scratch/owner"
{
  echo 'begin;'
  sed -n '/^create function pg_temp.complete/,/^select pg_temp.complete/p' app_api_environment_retirement.sql
  echo 'select pg_advisory_xact_lock(42613);'
} >&3
await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid)
  where s.application_name='retire_owner' and l.locktype='advisory' and l.objid=42613 and granted)"
# Both a duplicate ACK and fresh issuance must serialize behind finish.
PGAPPNAME=retire_ack db -v proof="$proof" 3>&- >"$scratch/ack" <<'SQL' &
set statement_timeout='30s';
set role service_role;
select amux.app_api_confirm_withdrawal(:'proof');
SQL
ack=$!
PGAPPNAME=retire_issue db -v app="$app" -v env="$env" -v gw="$gateway" -v gen="$gen" 3>&- >"$scratch/issue" <<'SQL' &
set statement_timeout='30s';
set role service_role;
select amux.app_api_issue_environment_caller(:'gw',:'app',:'env',:'gen',gen_random_uuid(),gen_random_uuid(),'replacement');
SQL
issue=$!
await_condition "select count(*)=2 from pg_stat_activity
 where application_name in ('retire_ack','retire_issue') and cardinality(pg_blocking_pids(pid))>0"
echo 'commit;' >&3
exec 3>&-
wait "$owner"
wait "$ack"
wait "$issue"
[[ $(<"$scratch/ack") == f ]]
[[ $(db -v rid="$(<"$scratch/issue")" <<'SQL'
select count(*)=1 from amux.app_api_environment_identities i join amux.app_secrets s on s.id=i.secret_id
 where i.reservation_id=:'rid' and s.ciphertext='replacement' and s.revoked_at is null
 and (select count(*) from amux.app_api_identity_retirements where retired_at is not null)=2;
SQL
) == t ]]
echo 'ok - finish releases only old references, late ACK rejected and new issuance retained'
