#!/usr/bin/env bash
# Run in a disposable PG17 B2 container, before applying the B1.API migrations.
set -euo pipefail
cd "$(dirname "$0")"
[[ ${A1_DISPOSABLE_DATABASE:-} == 1 && -n ${PGDATABASE:-} && ${PGHOST:-} == /*
   && $PGHOST != *,* && -z ${PGSERVICE:-} && -z ${PGHOSTADDR:-} ]] || exit 2
[[ -d /sys/class/net/lo && $(ls -1 /sys/class/net) == lo ]] || exit 2
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
[[ $(db -c "select current_user='supabase_admin' and inet_server_addr() is null
 and current_setting('server_version_num')::int/10000=17 and not exists(select from amux.apps)
 and to_regprocedure('amux.require_environment_release()') is not null
 and to_regclass('amux.app_api_deploy_scopes') is null
 and not exists(select from _selfhost.schema_migrations where filename like '%_app_api_b1_%')") == t ]] || exit 2
export MIGRATIONS_DIR
MIGRATIONS_DIR=$(mktemp -d)
trap 'rm -rf -- "$MIGRATIONS_DIR"' EXIT
apply() { APPLY_SEED=false bash ../../../deploy/self-host/init/apply-migrations.sh; }
ledger() { db -c "select filename from _selfhost.schema_migrations where filename like '%_app_api_b1_%' order by filename"; }
files=(../migrations/20261231060*_app_api_b1_*.sql)
[[ ${#files[@]} == 5 ]]
cp "${files[0]}" "$MIGRATIONS_DIR/"
apply >/dev/null
[[ $(ledger) == "${files[0]##*/}" ]]
# Disconnect after executing the ACK file, before COMMIT. Verify rollback
# from a fresh session before allowing the exact same files to resume.
db -c begin -f "${files[1]}"
[[ $(db -c "select to_regclass('amux.app_api_deploy_scopes') is not null
 and to_regprocedure('amux.app_api_b1_withdrawal_ack(jsonb,uuid)') is null") == t ]]
[[ $(ledger) == "${files[0]##*/}" ]]
cp "${files[@]}" "$MIGRATIONS_DIR/"
apply >/dev/null
[[ $(ledger) == "$(printf '%s\n' "${files[@]##*/}")" ]]
digest() { db -c "select md5(string_agg(filename||applied_at::text,',' order by filename)) from _selfhost.schema_migrations"; }
before=$(digest)
[[ $(apply | grep -c '^skip (already applied):') == 5 && $(digest) == "$before" ]]
# Interrupt the independent owner swap too. The next installation checks
# BOTH original function digests before installing the new pair.
install=../manual/hangzhou-dev/app-api-b1-entrypoints.sql
db -c begin -f "$install"
db -1 -f "$install"
echo 'B1.API prefix, ACK rollback, resume, replay and atomic entrypoint retry passed'
