#!/usr/bin/env bash
# Requires the migrated, disposable pgTAP database used by tests/run.sh.
# Example inside a fresh isolated fixture: A1_DISPOSABLE_DATABASE=1 bash app_environment_activate_race.sh
# Two sessions must see committed fixture rows. Destroy the scratch DB after the run.
set -euo pipefail
if [[ "${A1_DISPOSABLE_DATABASE:-}" != 1 || -z "${PGDATABASE:-}" ]]; then
  echo 'Set A1_DISPOSABLE_DATABASE=1 and PGDATABASE only in an isolated disposable test database.' >&2
  exit 2
fi
cd "$(dirname "$0")"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
# Share the synthetic organization, user, apps and mapping with the transactional test.
sed -n '/^\\set org /,/^-- End race fixture/p' app_environment_activate.test.sql | db
app=00000000-0000-0000-00a1-000000000005
await_condition() {
  for _ in {1..100}; do
    if [[ $(db -c "$1") = t ]]; then return 0; fi
    sleep 0.05
  done
  echo 'Expected lock condition did not occur' >&2
  return 1
}
# Start the winner and let its transaction hold the cutover locks.
switch="select amux.activate_app_environment('$app',amux.app_environment_source_revision('$app'),0,
  amux.app_environment_audit('$app')->>'targetRevision',amux.app_environment_api_evidence('$app')->>'revision',
  amux.initial_app_environment('$app'),'dev','race')"
mkfifo "$scratch/owner"
PGAPPNAME=a1_switch_owner db < "$scratch/owner" > "$scratch/owner.log" &
owner=$!
exec 3>"$scratch/owner"
printf '%s\n' "begin; $switch; select pg_advisory_xact_lock(16712);" >&3
await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid) where s.application_name='a1_switch_owner' and l.locktype='advisory' and l.objid=16712 and granted)"
# The losing switch must fail immediately. An old callback arriving during
# activation blocks on apps, then must see the newly committed writer.
PGAPPNAME=a1_switch_waiter db 3>&- > "$scratch/waiter.log" <<SQL &
begin;
set local statement_timeout='30s';
select no_plan();
select throws_ok(\$\$$switch\$\$,'55P03',null,'concurrent activation cannot claim writer');
select throws_ok(\$\$lock table amux.members in row exclusive mode nowait\$\$,'55P03',null,'membership fenced');
select throws_ok(\$\$lock table amux.app_api_confirmations in row exclusive mode nowait\$\$,'55P03',null,'approval fenced');
select throws_ok(\$\$update amux.apps set fc_status='live' where id='$app'\$\$,
 '55000','stale_environment_operation','blocked legacy projection cannot publish after commit');
select is((select count(*) from amux.app_environment_cutovers where app_id='$app'),1::bigint,'one switch');
select is(amux.app_environment_cutover('$app')->>'resultRevision',amux.app_environment_audit('$app')->>'targetRevision','stable result after commit');
select is((select generation from amux.app_environments where app_id='$app'),1::bigint,'one generation');
select * from finish();
rollback;
SQL
waiter=$!
await_condition "select exists(select from pg_stat_activity w join pg_stat_activity o on o.pid=any(pg_blocking_pids(w.pid)) where w.application_name='a1_switch_waiter' and o.application_name='a1_switch_owner')"
echo 'commit;' >&3
exec 3>&-
wait "$owner"
wait "$waiter"
cat "$scratch/waiter.log"
[[ $(grep -c '^ok ' "$scratch/waiter.log") = 7 ]]

# Hold an emergency stop uncommitted. A configuration writer may still see
# the old bit in its snapshot, but must never commit past that stop.
PGAPPNAME=a1_freeze_owner db < "$scratch/owner" > "$scratch/stop.log" &
owner=$!
exec 3>"$scratch/owner"
printf '%s\n' "begin; select amux.freeze_environment_writes('$app','dev','race',amux.initial_app_environment('$app'),1); select pg_advisory_xact_lock(16713);" >&3
await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid) where s.application_name='a1_freeze_owner' and l.locktype='advisory' and l.objid=16713 and granted)"
config_write="insert into amux.app_env_vars(app_id,key,value) values('$app','SETTING','v')"
db 3>&- > "$scratch/config.log" <<SQL
begin;
set local statement_timeout='5s';
select no_plan();
select throws_ok(\$\$$config_write\$\$,'55P03',null,'pending stop prevents a concurrent config write');
select * from finish();
rollback;
SQL
echo 'commit;' >&3
exec 3>&-
wait "$owner"
db >> "$scratch/config.log" <<SQL
begin;
select no_plan();
select throws_ok(\$\$$config_write\$\$,'55000','environment_writes_frozen','committed stop blocks config retry');
select is(amux.app_environment_cutover('$app')->'frozen','true'::jsonb,'stop persisted across connections');
select * from finish();
rollback;
SQL
cat "$scratch/config.log"
[[ $(grep -c '^ok ' "$scratch/config.log") = 3 ]]
