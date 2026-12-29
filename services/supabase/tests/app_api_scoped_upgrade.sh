#!/usr/bin/env bash
# Disposable local PG17 only. Bootstrap 6b0efa409 with ci-bootstrap.sql and
# apply-migrations.sh, then overlay the five scoped migrations and scoped tests.
# Run with A1_DISPOSABLE_DATABASE=1 PGDATABASE=postgres bash tests/app_api_scoped_upgrade.sh
# Writes synthetic role fixtures and commits the race. Discard the database.
# Never run on RDS. Ledger and runner login are outside this test.
set -euo pipefail
cd "$(dirname "$0")"
[[ ${A1_DISPOSABLE_DATABASE:-} == 1 && ${PGDATABASE:-} == postgres ]] || exit 2
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
[[ $(db -c "select current_user='supabase_admin' and inet_server_addr() is null
  and current_setting('server_version_num')::int/10000=17 and not exists(select from amux.apps)
  and (select count(*)=309 and max(filename)='20261230120000_app_api_environment_retirement.sql'
       from _selfhost.schema_migrations)") == t ]]
owner=teamclu_migration_owner
# Restore 4B.2 ownership from its manifest. Earlier DEFINERs and the B1 view
# stay with the original owner. Never assign all DEFINERs to the new role.
names=$(sed -nE 's/^create function amux\.([a-z_]+)\(.*/\1/p' ../migrations/20261230{09,10,11,12}*sql | sort -u | paste -sd, -)
db -v names="$names" <<'SQL'
begin;
create role teamclu_migration_owner nologin noinherit nobypassrls;
grant usage,create on schema amux to teamclu_migration_owner;
grant usage on schema auth,extensions to teamclu_migration_owner;
select format('alter table %s owner to teamclu_migration_owner',oid::regclass)
 from pg_class where relnamespace='amux'::regnamespace and relkind in ('r','p') order by oid \gexec
select format('alter function %s owner to teamclu_migration_owner',oid::regprocedure)
 from pg_proc where pronamespace='amux'::regnamespace and prokind='f'
 and (not prosecdef or proname=any(string_to_array(:'names',','))) \gexec
grant execute on function amux.lock_environment_snapshots(uuid[],uuid[]),
  amux.read_environment_snapshot(uuid,uuid,uuid) to teamclu_migration_owner;
grant select on amux.environment_gateway_dependencies to teamclu_migration_owner;
commit;
SQL
apply() {
  db -1 -c "set local role $owner" -f "$1"
}
files=(../migrations/202612301[3-6]*_app_api_scoped_*.sql)
[[ ${#files[@]} == 5 ]]
db -1 -f fixtures/app_api_scoped_legacy_owner.sql
precheck() {
  db -f ../manual/hangzhou-dev/app-api-scoped-precheck.sql
}
expect_error() {
  local error=$1 output
  shift
  if output=$("$@" 2>&1) || ! grep -Fq "permission denied for $error" <<<"$output"; then
    printf '%s\n' "$output" >&2
    exit 1
  fi
  echo "expected denial: $error"
}
missing=$(precheck)
for object in runtime_app app_api_stage_one_publisher_{is_current,direct_finish}; do
  grep -F "|amux.$object(" <<<"$missing" | grep -q MISSING_OR_UNEXPECTED
done
apply "${files[0]}"
expect_error 'schema app_api_writer' apply "${files[1]}"
db -c "grant usage,create on schema app_api_writer to $owner"
for file in "${files[@]:1}"; do apply "$file"; done

# Each omission must break the actual call path, not just a catalog probe.
expect_error 'function runtime_app' bash run.sh app_api_scoped_bindings.sql
expect_error 'function app_api_stage_one_publisher_direct_finish' bash run.sh app_api_scoped_withdrawal.sql
db -c "grant execute on function amux.runtime_app(uuid,uuid),
  amux.app_api_stage_one_publisher_direct_finish(uuid,uuid,bigint,uuid,boolean,text,text,jsonb) to $owner"
expect_error 'function app_api_stage_one_publisher_is_current' bash run.sh app_api_scoped_projection.sql
db -c "grant execute on function amux.app_api_stage_one_publisher_is_current(uuid,uuid,bigint,uuid) to $owner"
checks=$(precheck)
if grep -q MISSING_OR_UNEXPECTED <<<"$checks"; then echo "$checks"; exit 1; fi
db -c "revoke create on schema amux,app_api_writer from $owner"
db -c "revoke usage on schema app_api_writer from $owner"
expect_error 'schema app_api_writer' bash run.sh app_api_scoped_key_withdrawal.sql
db -c "grant usage on schema app_api_writer to $owner"
db -c 'revoke select on amux.app_environment_runtime from scoped_legacy_owner'
expect_error 'table app_environment_runtime' bash run.sh app_api_scoped_bindings.sql
db -c 'grant select on amux.app_environment_runtime to scoped_legacy_owner'
bash run.sh
bash app_api_scoped_withdrawal_race.sh
