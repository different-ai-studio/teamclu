#!/bin/bash
set -euo pipefail
umask 077
here=${RUNNER_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}
work=$(mktemp -d /tmp/rolepg.XXXXXX)
export PGHOST=$work PGDATABASE=teamclu_platform PGUSER=teamclu_platform_admin PGPORT=55321
unset PGHOSTADDR PGSERVICE PGPASSWORD DB_VERIFY_DEV_FINAL_LEDGER PGOPTIONS
export EXPECTED_DB_HOST=pgm-bp1n4sjje3fnz86a.rwlb.rds.aliyuncs.com
export EXPECTED_DB_USER=$PGUSER EXPECTED_DB_NAME=$PGDATABASE EXPECTED_LEDGER_COUNT=1 MIGRATION_DB_ROLE=teamclu_migration_owner
initdb --no-locale -E UTF8 -D "$work/db" -U fixture -A trust >/dev/null
pg_ctl -D "$work/db" -l "$work/log" -w -o "-h '' -k $work -p $PGPORT -c unix_socket_permissions=0700" start
trap 'pg_ctl -D "$work/db" -w -m fast stop && rm -rf "$work"' EXIT
createdb -U fixture "$PGDATABASE"
sql() { psql -XqAt -U fixture -v ON_ERROR_STOP=1 "$@"; }
sql <<'SQL'
create role teamclu_platform_admin login;
create role teamclu_migration_owner nologin;
grant teamclu_migration_owner to teamclu_platform_admin with set true, inherit false, admin false;
create schema amux authorization teamclu_migration_owner;
grant create on schema public to teamclu_migration_owner;
create schema _selfhost;
create table _selfhost.schema_migrations(filename text primary key,who name default current_user,login name default session_user);
insert into _selfhost.schema_migrations(filename) values ('seed.sql');
grant usage on schema _selfhost to teamclu_platform_admin;
grant select,insert(filename) on _selfhost.schema_migrations to teamclu_platform_admin;
create schema ops_mcp_reader_admin;
create table ops_mcp_reader_admin.frozen_read_scope(who name,login name);
grant usage on schema ops_mcp_reader_admin to teamclu_migration_owner;
grant select,insert,update,delete on ops_mcp_reader_admin.frozen_read_scope to teamclu_migration_owner;
create function ops_mcp_reader_admin.reconcile_business_reads() returns void language sql as 'insert into ops_mcp_reader_admin.frozen_read_scope values(current_user,session_user)';
SQL
export EXPECTED_LEDGER_MD5=$(sql -c "select md5('seed.sql')")
mkdir "$work/migrations"
cp "$here/image-entrypoint.sh" "$here/runner.sh" "$work/"
if [ -d "$here/prod" ] && [ -f "$here/prod/outputs.sha256" ]; then
    cp -R "$here/prod" "$work/prod"
else
    mkdir "$work/prod"
    (cd "$work/prod" && echo fixture > placeholder && sha256sum placeholder > outputs.sha256 && cp outputs.sha256 inputs.sha256)
fi
# These synthetic probes exercise the original and legacy adapter paths.
mkdir "$work/unified"
cp "$here/unified/steps.sql" "$work/unified/"
touch "$work/unified/outputs.sha256"
cd "$work"
export MIGRATION_PLAN_FILE="$work/migrations/migrations.sha256"
# Exercise the original entrypoint and runner. Redirect libpq only to the
# private fixture socket, even when the runner checks the real target name.
export FIXTURE_SOCKET="$work" FIXTURE_PSQL="$(command -v psql)"
cat > psql <<'PSQL'
#!/bin/sh
unset PGHOSTADDR
export PGHOST="$FIXTURE_SOCKET"
exec "$FIXTURE_PSQL" "$@"
PSQL
chmod 700 psql
run() {
    PATH="$work:$PATH" PGHOSTADDR=127.0.0.1 PGHOST="$EXPECTED_DB_HOST" "$@" sh "$work/image-entrypoint.sh" "$mode"
}
bundle() {
 echo "$1" > migrations/20261230010101_probe.sql
 (cd migrations && sha256sum *.sql >migrations.sha256)
 cp migrations/migrations.sha256 unified/legacy.sha256
}
deny() {
 local reason=$1
 shift
 if "$@" >failed.log 2>&1; then echo unexpected_success; exit 1; fi
 grep -F "$reason" failed.log || { cat failed.log; exit 1; }
}
bundle "create table amux.probe(id int);"
for mode in preflight apply; do
 deny "invalid Prod role contract" run env -u MIGRATION_DB_ROLE
 deny "invalid Prod role contract" run env MIGRATION_DB_ROLE=''
 deny "invalid Prod role contract" run env MIGRATION_DB_ROLE=teamclu_platform_admin
 deny "invalid Prod role contract" run env MIGRATION_DB_ROLE=another_role
done
mode=preflight
sql -c 'revoke teamclu_migration_owner from teamclu_platform_admin'
deny "permission denied to set role" run env
sql -c 'grant teamclu_migration_owner to teamclu_platform_admin with set true,inherit false'
mode=apply
sql -c 'alter function ops_mcp_reader_admin.reconcile_business_reads() rename to missing'
deny "owner privilege drift" run env
mode=preflight
sql -c 'alter function ops_mcp_reader_admin.missing() rename to reconcile_business_reads'
run env
test "$(sql -c "select to_regclass('amux.probe') is null")" = t
# Select an adapter in the release plan. The plain probe above must work
# without these prerequisites, but both adapter paths must fail before DDL.
mv prod original-prod
mkdir prod
cp migrations/*.sql prod/
cp migrations/migrations.sha256 prod/inputs.sha256
cp migrations/migrations.sha256 prod/outputs.sha256
sql <<'SQL'
create role teamclu_platform_function_owner nologin bypassrls;
grant teamclu_platform_function_owner to teamclu_platform_admin with set true, inherit false;
create schema auth;
grant usage on schema auth to teamclu_platform_admin;
create table auth.users(id uuid);
grant select(id) on auth.users to teamclu_platform_function_owner;
create schema app_api_writer authorization teamclu_migration_owner;
create schema extensions;
SQL
for mode in preflight apply; do
    deny "production adapter prerequisite drift" run env
done
test "$(sql -c "select to_regclass('amux.probe') is null and (select count(*)=1 from _selfhost.schema_migrations)")" = t
sql -c 'create extension btree_gist with schema extensions'
mode=preflight
run env
# Break each remaining prerequisite independently in the disposable cluster.
check_drift() {
    sql -c "$1"
    deny "production adapter prerequisite drift" run env
    sql -c "$2"
}
fn_owner=teamclu_platform_function_owner
admin=teamclu_platform_admin
mig=teamclu_migration_owner
check_drift "revoke $fn_owner from $admin" "grant $fn_owner to $admin with set true, inherit false"
check_drift "grant $fn_owner to $mig with set true, inherit false" "revoke $fn_owner from $mig"
check_drift "grant create on schema amux to $fn_owner" "revoke create on schema amux from $fn_owner"
check_drift "revoke select(id) on auth.users from $fn_owner" "grant select(id) on auth.users to $fn_owner"
check_drift "alter role $fn_owner login" "alter role $fn_owner nologin"
check_drift "alter schema app_api_writer owner to fixture" "alter schema app_api_writer owner to $mig"
# Remove the reverse edge first to avoid creating a membership cycle.
sql -c "revoke $mig from $admin"
sql -c "grant $admin to $mig with set true, inherit false"
# The admin must still be able to SET the migration role for this probe.
sql -c "alter role $admin superuser"
deny "production adapter prerequisite drift" run env
sql -c "alter role $admin nosuperuser; revoke $admin from $mig; grant $mig to $admin with set true, inherit false"
run env
mv prod probe-prod
mv original-prod prod
mode=apply
bundle "create table amux.probe(id int); set local role none;"
deny "wrong migration identity" run env
test "$(sql -c "select to_regclass('amux.probe') is null and (select count(*)=1 from _selfhost.schema_migrations)")" = t
bundle "create table amux.probe(id int);"
run env
run env
test "$(sql -c "select relowner::regrole from pg_class where oid='amux.probe'::regclass")" = teamclu_migration_owner
test "$(sql -c 'select who,login from ops_mcp_reader_admin.frozen_read_scope')" = 'teamclu_migration_owner|teamclu_platform_admin'
test "$(sql -c "select who,login from _selfhost.schema_migrations where filename<>'seed.sql'")" = 'teamclu_platform_admin|teamclu_platform_admin'
echo 'PASS: DDL, reconcile, ledger, preflight, role drift, rollback, retry'
