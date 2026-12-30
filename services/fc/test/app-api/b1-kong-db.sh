#!/usr/bin/env bash
# No database URL, TCP listener or cloud credentials. Only the local disposable Lima fixture.
set -euo pipefail
[[ ${APP_API_SCOPED_LIVE:-} == 1 ]]
cd "$(dirname "$0")/../../../.."
ssh_local() { ssh -F "${APP_API_LIMA_CONFIG:-/tmp/teamclu-stage1-lima/stage1/ssh.config}" -o BatchMode=yes lima-stage1 "$@"; }
name=b1joint-$(openssl rand -hex 8)
guest=/tmp/$name
engine='sudo -n /var/tmp/stage1-docker/docker/docker --host unix:///var/tmp/teamclu-stage1-db-rehearsal/docker.sock'
ssh_local "mkdir -m 700 $guest" </dev/null
cleanup() {
  ssh_local "if $engine inspect $name >/dev/null 2>&1; then $engine rm -fv $name >/dev/null || exit 1; fi; rm -rf -- $guest" </dev/null
}
trap cleanup EXIT
COPYFILE_DISABLE=1 tar --no-xattrs -cf - services/supabase/{migrations,tests,manual} deploy/self-host/init/apply-migrations.sh |
  ssh_local "tar xf - -C $guest"
ssh_local "bash -s -- $name" <<'GUEST'
set -euo pipefail
name=$1
d() { sudo -n /var/tmp/stage1-docker/docker/docker --host unix:///var/tmp/teamclu-stage1-db-rehearsal/docker.sock "$@"; }
db() { d exec -e PGPASSWORD=postgres -e PGUSER=supabase_admin -e PGDATABASE=postgres -e APPLY_SEED=false "$name" "$@"; }
d run --pull=never -d --name "$name" --network none -e POSTGRES_PASSWORD=postgres 127.0.0.1:59173/supabase/postgres@sha256:21ab971149317ea9cd12a8126fe4ebb34def08c8972956b0958cba0924409dab >/dev/null
for attempt in $(seq 1 90); do
  count=$(d logs "$name" 2>&1 | grep -c 'ready to accept connections' || true)
  if [[ $count -ge 2 ]] && db psql -Atc 'select 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
db mkdir /work
d cp /tmp/"$name"/. "$name:/work/"
db psql -X -v ON_ERROR_STOP=1 -f /work/services/supabase/tests/ci-bootstrap.sql > /tmp/"$name"/init.log 2>&1
db bash -c 'MIGRATIONS_DIR=/work/services/supabase/migrations bash /work/deploy/self-host/init/apply-migrations.sh' > /tmp/"$name"/apply.log 2>&1
GUEST
ssh_local "$engine exec -i -w /work/services/supabase/tests -e PGPASSWORD=postgres -e PGUSER=supabase_admin -e PGDATABASE=postgres $name psql -XqtA -v ON_ERROR_STOP=1"
