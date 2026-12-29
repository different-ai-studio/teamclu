#!/usr/bin/env bash
# Requires a fresh, empty, fully migrated disposable DB. Commits the switch!
set -euo pipefail
if [[ "${A1_DISPOSABLE_DATABASE:-}" != 1 || -z "${PGDATABASE:-}" ]]; then
  echo 'Only run against a disposable migrated database' >&2
  exit 2
fi
cd "$(dirname "$0")"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
db() { psql -XqtA -v ON_ERROR_STOP=1 -v VERBOSITY=terse "$@"; }
[[ $(db -c 'select not enabled and not exists(select from amux.apps) from amux.app_secret_mode') = t ]]
db >/dev/null <<'SQL'
begin;
\i fixtures/app_api_1b.sql
insert into amux.app_secrets(app_id,kind,ciphertext) values(:'a','storage_token',gen_random_uuid()::text);
select id from amux.app_api_ensure_caller(:'env',:'a','first',gen_random_uuid()::text);
insert into amux.app_environments(app_id,name) select id,'initial' from amux.apps;
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active','synthetic' from amux.app_environments;
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
select amux.backfill_app_secret_bindings();
commit;
SQL
# Emulate the operator's batch ID only inside this synthetic DB. The real
# command must read FC and verify every ciphertext before issuing the ID.
fixture_id() {
  db -f ../manual/app-secret-cutover-functions.psql -c 'select pg_temp.secret_check_id()'
}
switch_mode() {
  db -v writers_drained=yes -v check_id="$1" -f ../manual/app-secret-cutover.sql
}
stale=$(fixture_id)
mkfifo "$scratch/writer"
PGAPPNAME=a2_legacy db < "$scratch/writer" >/dev/null &
writer=$!
exec 3>"$scratch/writer"
echo "begin; set local idle_in_transaction_session_timeout='20s'; set local role service_role;
  update amux.app_secrets set ciphertext=gen_random_uuid()::text where kind='storage_token';
  select pg_advisory_xact_lock(28110);" >&3
for _ in {1..100}; do
  ready=$(db -c "select exists(select from pg_locks l join pg_stat_activity s using(pid)
    where s.application_name='a2_legacy' and l.locktype='advisory' and l.objid=28110 and granted)")
  [[ $ready = t ]] && break
  sleep 0.05
done
[[ $ready = t ]]
if switch_mode "$stale" 2>"$scratch/busy"; then exit 1; fi
grep -q 'could not obtain lock' "$scratch/busy"
echo "commit;" >&3
exec 3>&-
wait "$writer"
if switch_mode "$stale" 2>"$scratch/stale"; then exit 1; fi
grep -q 'preflight_changed' "$scratch/stale"
[[ $(db -c 'select enabled from amux.app_secret_mode') = f ]]
check_id=$(fixture_id)
[[ $(switch_mode "$check_id") = enabled ]]
[[ $(switch_mode "$check_id") = already_enabled ]]
if db -c "set role service_role; update amux.app_secrets set ciphertext=gen_random_uuid()::text where kind='storage_token'" 2>"$scratch/late"; then exit 1; fi
grep -q 'immutable_secret' "$scratch/late"
[[ $(fixture_id) = "$check_id" ]]
echo 'ok - in-flight writer, stale preflight, retry, no-op, rejected late write'
