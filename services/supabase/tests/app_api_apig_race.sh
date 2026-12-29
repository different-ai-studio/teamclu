#!/usr/bin/env bash
# Commits synthetic fixtures. Use only in a fully migrated disposable PG17 DB.
set -euo pipefail
cd "$(dirname "$0")"
[[ ${A1_DISPOSABLE_DATABASE:-} == 1 && -n ${PGDATABASE:-} && ${PGHOST:-} == /*
   && ${PGHOST} != *,* && -z ${PGSERVICE:-} && -z ${PGHOSTADDR:-} ]] || exit 2
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
[[ $(db -c "select current_user='supabase_admin' and inet_server_addr() is null
  and current_setting('server_version_num')::int/10000=17 and not exists(select from amux.apps)") == t ]] || exit 2
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
db > "$scratch/fixture" <<'SQL'
begin;
select no_plan();
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
insert into amux.app_api_apig_gateways values(:'env','gw-race','123','cn-hangzhou','env','api');
select * from finish();
commit;
select format('select amux.app_api_apig_grant(%L,%L,%L,%L,%L,%L,''GET'',%L,%L,%L,gen_random_uuid(),repeat(''Q'',95)||''='');',
 :'actor',:'a',:'ea',:'b',:'eb',:'op',:'path',gen_random_uuid(),:'env');
SQL
! grep -q '^not ok' "$scratch/fixture" || exit 1
grant_sql=$(tail -1 "$scratch/fixture")
await_condition() {
  for _ in {1..100}; do
    if [[ $(db -c "$1") == t ]]; then return 0; fi
    sleep 0.05
  done
  echo 'Lock wait timed out' >&2
  return 1
}
mkfifo "$scratch/owner"
PGAPPNAME=apig_owner db < "$scratch/owner" > "$scratch/first" &
owner_pid=$!
exec 3>"$scratch/owner"
echo "begin; set local role service_role; $grant_sql select pg_advisory_xact_lock(42613);" >&3
await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid)
  where s.application_name='apig_owner' and l.locktype='advisory' and l.objid=42613 and granted)"
PGAPPNAME=apig_waiter db 3>&- > "$scratch/second" <<SQL &
begin;
set local statement_timeout='30s';
set local role service_role;
$grant_sql
commit;
SQL
waiter_pid=$!
await_condition "select exists(select from pg_stat_activity w join pg_stat_activity o
  on o.pid=any(pg_blocking_pids(w.pid))
  where w.application_name='apig_waiter' and o.application_name='apig_owner')"
echo 'commit;' >&3
exec 3>&-
wait "$owner_pid"
wait "$waiter_pid"
[[ $(<"$scratch/first") == "$(<"$scratch/second")" ]]
[[ $(db -c "select (select count(*) from amux.app_secrets)=1
 and (select count(*) from amux.app_api_environment_identities)=1
 and (select count(*) from amux.app_api_issuance_requests)=1
 and (select count(*) from amux.app_api_environment_edges)=1
 and (select count(*) from amux.app_api_apig_jobs)=1
 and not exists(select from amux.app_api_jobs)") == t ]]
echo 'PASS two concurrent grants, one identity, one APIG task, no Kong task'
