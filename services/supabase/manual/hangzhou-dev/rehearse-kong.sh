#!/usr/bin/env bash
# Run from repo root. Only new --network none containers, synthetic credentials.
set -euo pipefail
pg=${PG_IMAGE:-supabase/postgres@sha256:21ab971149317ea9cd12a8126fe4ebb34def08c8972956b0958cba0924409dab}
kong=ghcr.io/different-ai-studio/teamclu-apps-internal-kong@sha256:43b56bbbb8a82a9e8eb83e11099732607465a04410eb6537116de555d54ca5eb
kong_id=sha256:9f661cc495e4e8d75f3edcc0a7366785bef7b5088354bc289c113a71b4d6128c
docker image inspect "$kong_id" >/dev/null 2>&1 || docker pull --platform linux/amd64 "$kong"
base=services/supabase/manual/hangzhou-dev
db=$(docker run --network none -d -e POSTGRES_PASSWORD=postgres "$pg")
gateway=
cleanup() {
  if [[ -n "$gateway" ]]; then docker rm -fv "$gateway" >/dev/null; fi
  docker rm -fv "$db" >/dev/null
}
trap cleanup EXIT
admin() { docker exec -i -e PGUSER=supabase_admin -e PGPASSWORD=postgres -e PGDATABASE="$database" -e APPLY_SEED=false "$db" "$@"; }
sql() { admin psql -X -v ON_ERROR_STOP=1 -qtA "$@"; }
for i in {1..100}; do
  if [[ $(docker logs "$db" 2>&1 | grep -c 'ready to accept connections') -ge 2 ]]; then break; fi
  sleep 1
done
database=postgres
if [[ ${1:-} == migrated ]]; then
  admin mkdir /work
  docker cp services/supabase/migrations "$db:/work/migrations"
  sql < services/supabase/tests/ci-bootstrap.sql
  admin bash -c 'MIGRATIONS_DIR=/work/migrations bash -s >/tmp/migration.log 2>&1 || { tail -20 /tmp/migration.log; exit 1; }' < deploy/self-host/init/apply-migrations.sh
  sql -c 'select count(*) from _selfhost.schema_migrations'
else
  sql -c 'create schema amux'
fi
sql -d template1 -c 'alter database postgres allow_connections false' \
  -c "select pg_terminate_backend(pid) from pg_stat_activity where datname='postgres'" \
  -c 'create database teamclu_platform template postgres'
database=teamclu_platform
sql -c "create table amux.sentinel(id int); insert into amux.sentinel values (42)"
sql < "$base/kong_preflight.sql" >/dev/null
sql -c "select nspname,nspacl from pg_namespace where nspname in ('public','amux','auth','storage','vault');"
wrapper=$(mktemp -d)
trap 'rm -f "$wrapper/psql"; rmdir "$wrapper"; cleanup' EXIT
admin mkdir -p "$PWD/services/supabase/tests"
docker cp services/supabase/tests/kong_app_internal.sql "$db:$PWD/services/supabase/tests/"
cat > "$wrapper/psql" <<'PSQL'
#!/usr/bin/env bash
docker exec -i -w "$PWD" -e PGPASSWORD=postgres "$db" psql "$@"
PSQL
chmod +x "$wrapper/psql"
export db
tap() {
  pg_prove --psql-bin "$wrapper/psql" -U supabase_admin -d teamclu_platform "$@" services/supabase/tests/kong_app_internal.sql
}
tap
sql -c "create role teamclu_dev_dms_admin login createrole password 'fixture'" \
  -c 'grant create on database teamclu_platform to teamclu_dev_dms_admin' \
  -c 'grant connect on database teamclu_platform to teamclu_dev_dms_admin with grant option'
provision() {
  admin env PGPASSWORD=fixture psql -h 127.0.0.1 -U teamclu_dev_dms_admin -v ON_ERROR_STOP=1 -f - < "$base/kong_app_internal.sql"
}
# A PUBLIC grant cannot be removed by revoking it from an individual login.
sql -c 'grant usage on schema amux to public'
if failure=$(provision 2>&1); then exit 1; fi
grep -q 'unsafe effective privileges' <<<"$failure" || { echo "$failure"; docker logs "$db" 2>&1 | grep -Ei 'fatal|signal|panic|error' | tail -10; exit 1; }
sql -c 'revoke usage on schema amux from public'
provision
tap -S kong_rehearsal=1
sql -c "alter role kong_app_internal_migrator password 'fixture'; alter role kong_app_internal_runtime password 'fixture'"
run_kong() {
  local role=$1 mode=$2
  shift 2
  docker run "$mode" --platform linux/amd64 --network "container:$db" \
    -e KONG_DATABASE=postgres -e KONG_PG_HOST=127.0.0.1 -e KONG_PG_DATABASE=teamclu_platform \
    -e KONG_PG_USER="kong_app_internal_$role" -e KONG_PG_PASSWORD=fixture -e KONG_PG_SCHEMA=kong_app_internal \
    -e KONG_NGINX_WORKER_PROCESSES=1 -e KONG_ADMIN_LISTEN=127.0.0.1:8001 \
    -e KONG_PLUGINS=acl,basic-auth,kong-upstream-jwt,request-transformer "$kong_id" "$@"
}
run_kong migrator --rm kong migrations bootstrap
run_kong migrator --rm kong migrations list
tap -S kong_rehearsal=1
deny() {
  local error
  if error=$("$@" 2>&1); then echo "Unexpected access"; exit 1; fi
  grep -q '42501' <<<"$error" || { echo "$error"; exit 1; }
}
for role in migrator runtime; do
  login=(psql -h 127.0.0.1 -U "kong_app_internal_$role" -v VERBOSITY=verbose -v ON_ERROR_STOP=1)
  admin env PGPASSWORD=fixture "${login[@]}" -c 'select current_user'
  deny admin env PGPASSWORD=fixture "${login[@]}" -c 'select * from amux.sentinel'
done
deny admin env PGPASSWORD=fixture "${login[@]}" -c 'create table kong_app_internal.denied(id int)'
deny admin env PGPASSWORD=fixture "${login[@]}" -c 'alter table kong_app_internal.services add column denied int'
for role in anon authenticated authenticator service_role; do
  deny sql -v VERBOSITY=verbose -c "set role $role; select * from kong_app_internal.services"
done
gateway=$(run_kong runtime -d)
api() { docker exec "$db" curl -fsS --max-time 3 "http://127.0.0.1:8001/$@"; }
ready() {
  for i in {1..60}; do
    if api status >/dev/null 2>&1; then return; fi
    sleep 1
  done
  docker logs --tail 20 "$gateway" 2>&1 | grep -v 'token for request debugging'
  exit 1
}
ready
api services -d name=probe -d url=http://127.0.0.1:8999 >/dev/null
docker restart "$gateway" >/dev/null
ready
api services/probe | grep -q '"name":"probe"'
[[ $(sql -c 'table amux.sentinel') == 42 ]]
echo 'Kong restart readback and business sentinel passed'
