#!/usr/bin/env bash
# Requires the migrated, disposable pgTAP database used by tests/run.sh.
# Example inside a fresh isolated fixture: A1_DISPOSABLE_DATABASE=1 bash app_environment_fence_race.sh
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
sed -n '/^\\set org /,/^-- End race fixture/p' app_environment_fence.test.sql | db
app=00000000-0000-0000-00a1-000000000005
env=$(db -c "select amux.initial_app_environment('$app')")
[[ "$env" =~ ^[0-9a-f-]{36}$ ]]

# Keep the owner transaction open until the second session is demonstrably
# blocked by it. No assumptions about which process the OS schedules first.
mkfifo "$scratch/owner"
PGAPPNAME=a1_fence_owner db < "$scratch/owner" > "$scratch/owner.log" &
owner=$!
exec 3>"$scratch/owner"
printf '%s\n' "begin; select amux.reserve_environment_deploy('$app','$env',null,'winner',gen_random_uuid()); select pg_advisory_xact_lock(16711);" >&3
await_condition() {
  for _ in {1..100}; do
    if [[ $(db -c "$1") = t ]]; then return 0; fi
    sleep 0.05
  done
  echo 'Expected lock condition did not occur' >&2
  return 1
}
await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid) where s.application_name='a1_fence_owner' and l.locktype='advisory' and l.objid=16711 and granted)"
PGAPPNAME=a1_fence_waiter db 3>&- > "$scratch/waiter.log" <<SQL &
begin;
set local statement_timeout='30s';
select no_plan();
select throws_ok(\$\$select amux.reserve_environment_deploy('$app','$env',null,'loser',gen_random_uuid())\$\$,
 '55000','lifecycle_conflict','second connection sees winning reservation');
select is((select count(*) from amux.app_lifecycle_operations where app_id='$app'),1::bigint,'no second operation');
select is((select generation from amux.app_environments where id='$env'),1::bigint,'one generation');
select * from finish();
rollback;
SQL
waiter=$!
await_condition "select exists(select from pg_stat_activity w join pg_stat_activity o on o.pid=any(pg_blocking_pids(w.pid)) where w.application_name='a1_fence_waiter' and o.application_name='a1_fence_owner')"
echo 'commit;' >&3
exec 3>&-
wait "$owner"
wait "$waiter"
cat "$scratch/waiter.log"
[[ $(grep -c '^ok ' "$scratch/waiter.log") = 3 ]]

# Admit a B1 preflight first. A delete must observe it after the admission
# commits and persist its drain barrier while waiting for cancellation.
user=00000000-0000-0000-00a1-000000000003
drain=00000000-0000-0000-00a1-000000000007
db <<SQL
select amux.cancel_app_deploy_preflight('$app','winner');
insert into amux.app_environments(app_id,name) values('00000000-0000-0000-00a1-000000000006','initial');
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 select app_id,id,'active',amux.app_environment_source_revision(app_id) from amux.app_environments where app_id<>'$app';
update amux.apps set default_environment_id=amux.initial_app_environment(id),default_work_environment_id=amux.initial_app_environment(id);
update amux.app_environment_creation set enabled=true;
\i ../manual/app-secret-cutover-functions.psql
select pg_temp.cutover(true,pg_temp.secret_check_id());
insert into amux.app_environments(app_id,name) values('$app','test');
SQL
other=$(db -c "select id from amux.app_environments where app_id='$app' and name='test'")
# Two admins read all + required. Changing scope and clearing rules are
# individually valid but cannot both commit from the same auth snapshot.
service="amux.environment_service('$user','$app','$other','admin',"
db >/dev/null <<SQL
select $service '{"auth_mode":"platform","auth_scope":"all","auth_rules":[{"path":"/private","auth":"required"}],"expected_auth_revision":"0"}');
SQL
PGAPPNAME=b1_auth_owner db < "$scratch/owner" > "$scratch/owner.log" &
owner=$!
exec 3>"$scratch/owner"
cat >&3 <<SQL
begin;
select $service '{"auth_scope":"paths","expected_auth_revision":"1"}');
select pg_advisory_xact_lock(16713);
SQL
await_condition "select exists(select from pg_locks where locktype='advisory' and objid=16713 and granted)"
PGAPPNAME=b1_auth_waiter db 3>&- > "$scratch/auth.log" <<SQL &
begin;
set local statement_timeout='30s';
select no_plan();
select throws_ok(\$\$select $service '{"auth_rules":[],"expected_auth_revision":"1"}')\$\$,
 'PT409','auth_revision_conflict','blocked writer detects committed auth change');
select is($service null)->'projection'->>'auth_scope','paths','winning scope retained');
select is($service null)->'projection'->'auth_rules'->0->>'auth','required','required rule retained');
select * from finish();
rollback;
SQL
waiter=$!
await_condition "select exists(select from pg_stat_activity w join pg_stat_activity o on o.pid=any(pg_blocking_pids(w.pid)) where w.application_name='b1_auth_waiter' and o.application_name='b1_auth_owner')"
echo 'commit;' >&3
exec 3>&-
wait "$owner"
wait "$waiter"
cat "$scratch/auth.log"
[[ $(grep -c '^ok ' "$scratch/auth.log") = 3 ]]

begin_deploy() {
  echo "select amux.environment_operation('$user','$app','$1','begin',jsonb_build_object('kind','deploy','token','$1','idempotencyKey','same','revision','sha','attemptId',gen_random_uuid(),'expectedRevision',amux.environment_operation('$user','$app','$1','read','{}')->>'revision'))"
}
PGAPPNAME=b1_owner db < "$scratch/owner" > "$scratch/owner.log" &
owner=$!
exec 3>"$scratch/owner"
echo "begin; $(begin_deploy "$env"); select pg_advisory_xact_lock(16712);" >&3
await_condition "select exists(select from pg_locks l join pg_stat_activity s using(pid) where s.application_name='b1_owner' and l.locktype='advisory' and l.objid=16712 and granted)"
PGAPPNAME=b1_delete db 3>&- -c "select amux.drain_environment_operations('$app','$drain')" > "$scratch/drain.log" &
waiter=$!
await_condition "select exists(select from pg_stat_activity w join pg_stat_activity o on o.pid=any(pg_blocking_pids(w.pid)) where w.application_name='b1_delete' and o.application_name='b1_owner')"
echo 'commit;' >&3
exec 3>&-
wait "$owner"
wait "$waiter"
[[ $(cat "$scratch/drain.log") == f ]]
db > "$scratch/b1.log" <<SQL
select no_plan();
select throws_ok(\$\$$(begin_deploy "$other")\$\$,'55000','lifecycle_conflict','drain blocks sibling admission');
select amux.environment_operation('$user','$app','$env','read','{}')->'operation' as fence \gset
select amux.environment_operation('$user','$app','$env','cancel',:'fence');
select ok(amux.drain_environment_operations('$app','$drain'),'delete can proceed only after drain');
select ok(not amux.drain_environment_operations('$app',gen_random_uuid(),true),'different owner cannot release');
select ok(amux.drain_environment_operations('$app','$drain',true),'owner releases');
$(begin_deploy "$other");
select throws_ok(format('select amux.environment_operation(%L,%L,%L,''upload'',%L)','$user','$app','$env',:'fence'),
 '55000','stale_environment_operation','late callback cannot affect sibling');
select is((select count(*) from amux.app_environment_operations where environment_id='$other' and finished_at is null),1::bigint,'sibling still owns lock');
select * from finish();
SQL
cat "$scratch/b1.log"
[[ $(grep -c '^ok ' "$scratch/b1.log") = 6 ]]
