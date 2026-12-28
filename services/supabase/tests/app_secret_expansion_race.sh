#!/usr/bin/env bash
# Requires a fresh migrated test DB. Both sessions need committed fixture rows.
set -euo pipefail
if [[ "${A1_DISPOSABLE_DATABASE:-}" != 1 || -z "${PGDATABASE:-}" ]]; then
  echo 'Only run with A1_DISPOSABLE_DATABASE=1 and PGDATABASE in a disposable database.' >&2
  exit 2
fi
cd "$(dirname "$0")"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
db() { psql -XqtA -v ON_ERROR_STOP=1 -v VERBOSITY=verbose "$@"; }
await_condition() {
  for _ in {1..100}; do
    if [[ $(db -c "$1") = t ]]; then return 0; fi
    sleep 0.05
  done
  echo 'Expected lock condition did not occur' >&2
  return 1
}

db <<'SQL'
begin;
\i fixtures/app_api_1b.sql
select id caller from amux.app_api_ensure_caller(:'env',:'a','first',gen_random_uuid()::text) \gset
insert into amux.app_environments(app_id,name) values(:'a','initial') returning id ea \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 values(:'a',:'ea','shadow','fixture');
commit;
SQL
app=00000000-0000-0010-0000-000000000011
[[ $(db -c "select count(*) from amux.app_api_callers c join amux.app_secrets s on s.id=c.secret_id
  where c.app_id='$app' and c.app_environment_id is null and s.app_environment_id is null") = 1 ]]

# Hold the caller like the old deploy writer. Wait for backfill to block on
# that row, then force A1's BEFORE UPDATE trigger to acquire the secret.
mkfifo "$scratch/writer"
PGAPPNAME=a2_writer db < "$scratch/writer" > /dev/null &
writer=$!
exec 3>"$scratch/writer"
echo "begin; set local statement_timeout='15s';
  select id from amux.app_api_callers where app_id='$app' for update;
  select pg_advisory_xact_lock(28109);" >&3
await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid)
  where s.application_name='a2_writer' and l.locktype='advisory' and l.objid=28109 and granted)"
PGAPPNAME=a2_backfill db 3>&- -c "set statement_timeout='15s'; set role service_role;
  select amux.backfill_app_secret_bindings()" > /dev/null &
backfill=$!
await_condition "select exists(select from pg_stat_activity b join pg_stat_activity w
  on w.pid=any(pg_blocking_pids(b.pid)) where b.application_name='a2_backfill' and w.application_name='a2_writer')"
echo "update amux.app_api_callers set deployed_revision=1,deployed_app_revision='race'
  where app_id='$app'; commit;" >&3
exec 3>&-
status=0
wait "$writer" || status=1
wait "$backfill" || status=1
[[ $status = 0 ]]
[[ $(db -c "select count(*) from amux.app_api_callers c join amux.app_secrets s on s.id=c.secret_id
  where c.app_id='$app' and c.deployed_app_revision='race' and s.encryption_version=1
    and c.app_environment_id=amux.initial_app_environment(c.app_id)
    and s.app_environment_id=c.app_environment_id") = 1 ]]
echo 'ok - legacy caller update and concurrent backfill both committed with the original V1 binding'
