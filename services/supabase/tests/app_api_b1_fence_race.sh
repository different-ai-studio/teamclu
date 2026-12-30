#!/usr/bin/env bash
# Installs committed synthetic fixtures. Discard this isolated DB afterwards.
set -euo pipefail
if [[ ${A1_DISPOSABLE_DATABASE:-} != 1 || -z ${PGDATABASE:-} || ${PGHOST:-/} != /* || -n ${PGSERVICE:-} || -n ${PGHOSTADDR:-} ]]; then
  echo 'Requires an explicitly disposable local socket database.' >&2
  exit 2
fi
cd "$(dirname "$0")"
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
[[ $(db -c "select inet_server_addr() is null and not exists(select from amux.apps)
 and to_regprocedure('amux.app_api_b1_lock(uuid,uuid)') is not null") == t ]]
scratch=$(mktemp -d)
trap 'exec 3>&-; rm -rf -- "$scratch"' EXIT
mkfifo "$scratch/owner"
scenario=${1:-freeze}
[[ $scenario == freeze || $scenario == revoke ]] || exit 2
{
  if [[ $scenario == revoke ]]; then
    sed '/^savepoint post_claim;$/,$d' app_api_b1_fences.sql
  else
    sed -n '1,/^-- End race fixture$/p' app_api_b1_fences.sql
    echo "select amux.begin_environment_release(:'admin',:'a',:'et',:'body') admitted \gset"
  fi
  cat <<'SQL'
select * from finish();
commit;
SQL
} | db >"$scratch/setup"
grep -q '^1\.\.' "$scratch/setup"
if grep -q '^not ok' "$scratch/setup"; then exit 1; fi

await_condition() {
  for _ in {1..100}; do
    if [[ $(db -c "$1") == t ]]; then return 0; fi
    sleep 0.05
  done
  echo "Timed out waiting for $1" >&2
  exit 1
}

if [[ $scenario == revoke ]]; then
  # The target commits revocation while two service-role copies of the
  # exact failed finish are waiting. Neither can publish or re-enable it.
  PGAPPNAME=b1_revoker db <"$scratch/owner" >"$scratch/revoke" &
  winner=$!
  exec 3>"$scratch/owner"
  cat >&3 <<'SQL'
begin;
select actor_id actor,id edge from amux.app_api_environment_edges where revoked_at is null and path='/internal/api/v1/items' \gset
set local role service_role;
select amux.app_api_revoke_environment_edge(:'actor',:'edge');
select pg_advisory_xact_lock(42614);
SQL
  await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid)
    where s.application_name='b1_revoker' and l.locktype='advisory' and l.objid=42614 and granted)"
  waiters=()
  for i in 1 2; do
    PGAPPNAME=b1_finish_$i db 3>&- >"$scratch/finish$i" <<'SQL' &
begin;
set local statement_timeout='20s';
select a.user_id u,o.app_id app,o.environment_id env,
 amux.operation_fence(o)||jsonb_build_object('attempt',o.attempt_id,'revision',o.source_ref,
 'requestHash',o.request_hash,'status','failed') payload
 from amux.app_environment_operations o join amux.actors a on a.id=o.actor_id
 where o.state='deploying' and o.finished_at is null \gset
set local role service_role;
select amux.environment_operation(:'u',:'app',:'env','finish',:'payload') is not null;
commit;
SQL
    waiters+=("$!")
  done
  await_condition "select count(*)=2 from pg_stat_activity where application_name in ('b1_finish_1','b1_finish_2')
    and cardinality(pg_blocking_pids(pid))>0"
  echo 'commit;' >&3
  exec 3>&-
  wait "$winner"
  for waiter in "${waiters[@]}"; do wait "$waiter"; done
  for f in revoke finish1 finish2; do grep -qx t "$scratch/$f"; done
  [[ $(db -c "select count(*)=1 from amux.app_environment_operations o
    join amux.app_environment_deployments d on d.id=o.attempt_id
    join amux.app_environments e on e.id=o.environment_id
    join amux.app_api_deploy_scopes f on f.operation_id=o.id
    join amux.app_api_environment_edges edge on edge.id=f.edge_id
    where o.finished_at is not null and o.state='failed' and d.status='failed'
      and e.current_deployment_id is null and edge.revoked_at is not null
      and edge.current_request is null and edge.confirmed_request is null") == t ]]
  echo 'ok - target revocation wins, both failed finishes settle without publication'
  exit 0
fi

# Freeze the opposite end while a previously admitted deployment queues.
PGAPPNAME=b1_freezer db <"$scratch/owner" >"$scratch/winner" &
winner=$!
exec 3>"$scratch/owner"
cat >&3 <<'SQL'
begin;
update amux.app_environments set frozen=true where id=(select target_app_environment_id from amux.app_api_environment_edges);
select pg_advisory_xact_lock(42613);
SQL
await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid)
  where s.application_name='b1_freezer' and l.locktype='advisory' and l.objid=42613 and granted)"
PGAPPNAME=b1_waiter db 3>&- >"$scratch/waiter" <<'SQL' &
begin;
set local statement_timeout='20s';
select no_plan();
select format('select amux.environment_operation(%L,%L,%L,''upload'',%L)',
 a.user_id,o.app_id,o.environment_id,amux.operation_fence(o)||jsonb_build_object('gitCommitSha',o.source_sha))
 as command from amux.app_environment_operations o join amux.actors a on a.id=o.actor_id \gset
set local role service_role;
select throws_ok(:'command','55000','stale_environment_operation','late upload rejected after peer freeze');
reset role;
select * from finish();
commit;
SQL
waiter=$!
await_condition "select exists(select from pg_stat_activity w join pg_stat_activity o
  on o.pid=any(pg_blocking_pids(w.pid)) where w.application_name='b1_waiter' and o.application_name='b1_freezer')"
echo 'commit;' >&3
exec 3>&-
wait "$winner"
wait "$waiter"
grep -q '^ok 1 - late upload rejected' "$scratch/waiter"
[[ $(db -c "select o.state='reserved' and o.finished_at is null and d.status='pending' and d.release_id is null
  from amux.app_environment_operations o join amux.app_environment_deployments d on d.id=o.attempt_id") == t ]]
echo 'ok - peer freeze wins, no late upload or release'
