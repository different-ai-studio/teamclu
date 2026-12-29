#!/usr/bin/env bash
# The fixture commits. Run only on an empty disposable installation.
set -euo pipefail
[[ ${A1_DISPOSABLE_DATABASE:-} == 1 && -n ${PGDATABASE:-} ]] || exit 2
cd "$(dirname "$0")"
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
[[ $(db -c 'select not exists(select from amux.apps)') == t ]] || exit 2
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
{
  sed -n '1,/^select pg_temp.upload(.*:.*f.*);/p' app_environment_releases.test.sql
  cat <<'SQL'
create view public.release_fixture as select :'u'::uuid as u, :'a'::uuid as a, :'et'::uuid as e, :'f'::jsonb as f, :'m'::jsonb as m;
commit;
SQL
} | db >/dev/null
await_condition() {
  for _ in {1..100}; do
    if [[ $(db -c "$1") == t ]]; then return 0; fi
    sleep 0.05
  done
  echo 'Missing expected lock' >&2
  exit 1
}
seal='select amux.seal_release(u,a,e,f,m,null) from public.release_fixture;'
mkfifo "$scratch/owner"
PGAPPNAME=b2_release_owner db < "$scratch/owner" > "$scratch/first" &
owner=$!
exec 3>"$scratch/owner"
echo "begin; $seal select pg_advisory_xact_lock(16731);" >&3
await_condition "select exists(select from pg_locks where locktype='advisory' and objid=16731 and granted)"
PGAPPNAME=b2_release_waiter db -c "$seal" 3>&- > "$scratch/second" &
waiter=$!
await_condition "select exists(select from pg_stat_activity w join pg_stat_activity o on o.pid=any(pg_blocking_pids(w.pid))
  where w.application_name='b2_release_waiter' and o.application_name='b2_release_owner')"
echo 'commit;' >&3
exec 3>&-
wait "$owner"
wait "$waiter"
[[ $(head -1 "$scratch/first") == "$(cat "$scratch/second")" ]]
[[ $(db -c 'select count(*) from amux.app_releases') == 1 ]]
echo 'ok - concurrent seal returns one immutable release'

# A concurrent retry and cleanup must see the committed recovery.
recover="select amux.release_archive_binding(u,a,e,f,jsonb_set(m->'artifact','{locator}',
  to_jsonb(replace(m#>>'{artifact,locator}',repeat('9',64),repeat('8',64)))) || '{\"versionId\":\"v2\"}') from public.release_fixture;"
PGAPPNAME=b2_release_owner db < "$scratch/owner" > "$scratch/first" &
owner=$!
exec 3>"$scratch/owner"
echo "begin; $recover select pg_advisory_xact_lock(16731);" >&3
await_condition "select exists(select from pg_locks where locktype='advisory' and objid=16731 and granted)"
PGAPPNAME=b2_release_waiter db -c "$recover" 3>&- > "$scratch/second" &
waiter=$!
PGAPPNAME=b2_release_reclaim db -c 'select amux.claim_release_reclaim(app_id,id) from amux.app_releases' 3>&- > "$scratch/claim" &
claimant=$!
await_condition "select count(*)=2 from pg_stat_activity where application_name in ('b2_release_waiter','b2_release_reclaim')
  and cardinality(pg_blocking_pids(pid))>0"
echo 'commit;' >&3
exec 3>&-
wait "$owner"
wait "$waiter"
wait "$claimant"
[[ $(head -1 "$scratch/first") == "$(cat "$scratch/second")" && $(cat "$scratch/claim") == f ]]
[[ $(db -c 'select count(*) from amux.app_release_archive_recoveries') == 1 ]]
echo 'ok - recovery retry is idempotent and cleanup refused after lock wait'
