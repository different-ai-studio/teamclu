#!/usr/bin/env bash
# Run against an empty, fully migrated disposable CI database. Every case
# rolls back, including role creation. Exercise the actual migration block.
set -euo pipefail
[[ ${A1_DISPOSABLE_DATABASE:-} == 1 && -n ${PGDATABASE:-} ]] || exit 2
cd "$(dirname "$0")"
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
[[ $(db -c 'select not exists(select from amux.apps)') == t ]] || exit 2
install=$(sed -n '/^do \$install_audit\$$/,/^\$install_audit\$;$/p' ../migrations/20261231030000_app_environment_releases.sql)
[[ -n $install ]] || exit 2
check() {
  local result
  if result=$(db 2>&1 <<SQL
begin;
create role teamclu_platform_admin nologin;
create role teamclu_migration_owner nologin;
grant usage on schema amux to teamclu_platform_admin,teamclu_migration_owner;
alter function amux.app_environment_audit(uuid) owner to teamclu_platform_admin;
$2
set local role teamclu_migration_owner;
$install
rollback;
SQL
  ); then
    [[ $1 == accept ]] || { echo "Unexpectedly accepted: $2" >&2; exit 1; }
  else
    [[ $1 == reject && $result == *"B2 app_environment_audit preinstallation or privileges do not match"* ]] ||
      { echo "$result" >&2; exit 1; }
  fi
}
check accept ''
check reject 'alter function amux.app_environment_audit(uuid) owner to service_role;'
check reject 'alter function amux.app_environment_audit(uuid) security invoker;'
check reject "alter function amux.app_environment_audit(uuid) set timezone to 'Asia/Shanghai';"
check reject 'grant create on schema amux to teamclu_platform_admin;'
check reject 'grant execute on function amux.app_environment_audit(uuid) to public;'
check reject 'grant execute on function amux.app_environment_audit(uuid) to service_role with grant option;'
check reject 'revoke execute on function amux.app_environment_audit(uuid) from service_role;'
