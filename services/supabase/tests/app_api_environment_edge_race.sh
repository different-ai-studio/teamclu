#!/usr/bin/env bash
# Requires the fully migrated disposable pgTAP DB. Both sessions need
# committed fixtures, so discard that DB after this test.
set -euo pipefail
if [[ ${A1_DISPOSABLE_DATABASE:-} != 1 || -z ${PGDATABASE:-} ]]; then
  echo 'Set A1_DISPOSABLE_DATABASE=1 and PGDATABASE on a disposable DB only.' >&2
  exit 2
fi
cd "$(dirname "$0")"
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
[[ $(db -c 'select not exists(select from amux.apps)') == t ]]
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkfifo "$scratch/owner"

# Reuse the two deployed identities, stopping just before the last ACK.
{
  sed -n "1,/^select ok(.*'provider proof');/p" app_api_environment_edges.sql
  echo 'reset role;'
  echo 'select * from finish();'
  echo 'commit;'
} | db > "$scratch/fixture"
if grep -q '^not ok' "$scratch/fixture"; then cat "$scratch/fixture"; exit 1; fi

await_condition() {
  for _ in {1..100}; do
    if [[ $(db -c "$1") == t ]]; then return 0; fi
    sleep 0.05
  done
  echo "Lock condition timed out: $1" >&2
  return 1
}

run_race() {
  local winner=$1 waiter=$2 waiter_result=$3 gateway_count=$4
  local actor edge req ctx owner_pid waiter_pid
  # Get the exact original challenge before starting either transaction.
  IFS='|' read -r actor edge req ctx < <(db -c "
    select actor_id,id,current_request,amux.app_api_begin_environment_edge(actor_id,id,current_request)
    from amux.app_api_environment_edges where revoked_at is null")
  local args=(-v actor="$actor" -v edge="$edge" -v req="$req" -v ctx="$ctx")
  [[ $(db "${args[@]}" <<'SQL'
select not amux.app_api_environment_edge_ready(:'edge') and count(*)=2
 from amux.app_api_environment_edge_audit where edge_id=:'edge' and action in ('caller','provider');
SQL
  ) == t ]]
  PGAPPNAME=edge_owner db "${args[@]}" < "$scratch/owner" > "$scratch/owner.log" &
  owner_pid=$!
  exec 3>"$scratch/owner"
  # This advisory lock signals that the actual write already took place.
  echo "begin; set local role service_role; $winner select pg_advisory_xact_lock(42612);" >&3
  await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid)
    where s.application_name='edge_owner' and l.locktype='advisory' and l.objid=42612 and granted)"
  PGAPPNAME=edge_waiter db "${args[@]}" 3>&- > "$scratch/waiter.log" <<SQL &
begin;
set local statement_timeout='30s';
set local role service_role;
$waiter
commit;
SQL
  waiter_pid=$!
  await_condition "select exists(select from pg_stat_activity w join pg_stat_activity o
    on o.pid=any(pg_blocking_pids(w.pid))
    where w.application_name='edge_waiter' and o.application_name='edge_owner')"
  echo 'commit;' >&3
  exec 3>&-
  wait "$owner_pid"
  wait "$waiter_pid"
  [[ $(<"$scratch/owner.log") == t && $(<"$scratch/waiter.log") == "$waiter_result" ]]
  [[ $(db "${args[@]}" -v expected="$gateway_count" <<'SQL'
select not amux.app_api_environment_edge_ready(:'edge')
  and not amux.app_api_confirm_environment_edge(:'req','gateway',:'ctx')
  and exists(select from amux.app_api_environment_edges where id=:'edge'
    and revoked_at is not null and current_request is null and confirmed_request is null)
  and count(*) filter(where action='gateway')=:expected
  and count(*) filter(where action='revoke')=1
 from amux.app_api_environment_edge_audit where edge_id=:'edge';
SQL
  ) == t ]]
}

ack="select amux.app_api_confirm_environment_edge(:'req','gateway',:'ctx');"
revoke="select amux.app_api_revoke_environment_edge(:'actor',:'edge');"
run_race "$revoke" "$ack" f 0
echo 'ok - blocked ACK sees committed revoke and writes no gateway proof'

# A new intent and request for the same pair test the inverse lock order.
db > "$scratch/regrant" <<'SQL'
select actor_id actor,caller_app_id a,caller_app_environment_id ea,target_app_id b,
 target_app_environment_id eb,operation_id op,method,path,gen_random_uuid() req
 from amux.app_api_environment_edges where revoked_at is not null \gset
set role service_role;
select amux.app_api_resolve_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op',:'method',:'path') scope \gset
select amux.app_api_prepare_environment_edge(:'actor',:'a',:'ea',:'b',:'eb',:'op',:'method',:'path',:'scope',gen_random_uuid()) edge \gset
select amux.app_api_begin_environment_edge(:'actor',:'edge',:'req') ctx \gset
select amux.app_api_confirm_environment_edge(:'req','caller',:'ctx');
select amux.app_api_confirm_environment_edge(:'req','provider',:'ctx');
SQL
run_race "$ack" "$revoke" t 1
echo 'ok - blocked revoke clears the confirmed request and fences duplicate ACKs'
