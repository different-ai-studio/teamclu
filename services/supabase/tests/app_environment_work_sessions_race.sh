#!/usr/bin/env bash
# Committed fixture. Run once in a disposable, freshly migrated pgTAP DB.
set -euo pipefail
[[ "${A1_DISPOSABLE_DATABASE:-}" == 1 && -n "${PGDATABASE:-}" ]] || exit 2
cd "$(dirname "$0")"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
{ sed '/^select is(amux.app_work_binding/,$d' app_environment_work_sessions.test.sql
  echo 'commit;'
} | db >/dev/null
app=00000000-0000-0010-0000-000000000011
admin=00000000-0000-0010-0000-000000000201
sid=$(db -c "select id from amux.sessions where app_id='$app'")
bind() {
  echo "select amux.app_work_binding('$admin','$app','$sid',id,
    jsonb_build_object('repositoryId','github:31','branch',branch,'bindingRevision',
    amux.read_app_environment_source('$admin','$app',id)->>'bindingRevision'))
    from amux.app_environments where app_id='$app' and name='$1';"
}
await_condition() {
  for _ in {1..100}; do
    if [[ $(db -c "$1") = t ]]; then return 0; fi
    sleep 0.05
  done
  return 1
}
mkfifo "$scratch/owner"
PGAPPNAME=b2_work_owner db < "$scratch/owner" > "$scratch/owner.log" &
owner=$!
exec 3>"$scratch/owner"
echo "begin; $(bind test) select pg_advisory_xact_lock(16731);" >&3
await_condition "select exists(select from pg_locks where locktype='advisory' and objid=16731 and granted)"
PGAPPNAME=b2_work_waiter db 3>&- > "$scratch/waiter.log" <<SQL &
set statement_timeout='30s';
select plan(1);
select throws_ok(\$\$$(bind initial)\$\$,'PT409',null,'concurrent second work target denied');
select * from finish();
SQL
waiter=$!
await_condition "select exists(select from pg_stat_activity w join pg_stat_activity o on o.pid=any(pg_blocking_pids(w.pid)) where w.application_name='b2_work_waiter' and o.application_name='b2_work_owner')"
echo 'commit;' >&3
exec 3>&-
wait "$owner"
wait "$waiter"
cat "$scratch/waiter.log"
grep -q '^ok 1' "$scratch/waiter.log"
[[ $(db -c "select name from amux.app_environment_work_sessions w join amux.app_environments e on e.id=w.environment_id where w.session_id='$sid'") = test ]]
