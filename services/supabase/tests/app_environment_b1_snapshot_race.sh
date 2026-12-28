#!/usr/bin/env bash
# Run only on a fresh disposable database migrated up to (but excluding) B1.
set -euo pipefail
[[ ${A1_DISPOSABLE_DATABASE:-} == 1 && -n ${PGDATABASE:-} ]] || exit 2
cd "$(dirname "$0")"
db() { psql -XqtA -v ON_ERROR_STOP=1 "$@"; }
[[ $(db -c "select to_regclass('amux.app_environment_permissions') is null and not exists(select from amux.apps)") = t ]]
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
# Activate under the old schema and commit its original audit receipt.
{
  sed -n '/^\\set org /,/^-- End race fixture/p' app_environment_activate.test.sql
  cat <<'SQL'
select amux.activate_app_environment(:'a',amux.app_environment_source_revision(:'a'),0,
 amux.app_environment_audit(:'a')->>'targetRevision',amux.app_environment_api_evidence(:'a')->>'revision',
 :'eid','dev','run1');
SQL
} | db >/dev/null
db -f ../migrations/20261229090000_app_environment_b1_access.sql
# At this point no policy revision trigger has been installed. Verify the
# digest itself accounts for non-default flags and ignores unrelated columns.
db <<'SQL'
begin;
alter table amux.app_environments add column future_metadata text default 'extra';
do $$
declare aid uuid; original text;
begin
  select app_id,result_revision into strict aid,original from amux.app_environment_cutovers;
  if amux.app_environment_audit(aid)->>'targetRevision' is distinct from original then
    raise exception 'default or future field broke A1 digest';
  end if;
  update amux.app_environments set protected=true where app_id=aid;
  if amux.app_environment_audit(aid)->>'targetRevision' is not distinct from original then
    raise exception 'policy omitted from digest';
  end if;
end $$;
rollback;
SQL
db -f ../migrations/20261229100000_app_environment_b1_snapshot.sql
app=00000000-0000-0000-00a1-000000000005
actor=00000000-0000-0000-00a1-000000000004
env=$(db -c "select amux.initial_app_environment('$app')")
[[ "$env" =~ ^[0-9a-f-]{36}$ ]]
# Run the actual revert in a rolled-back transaction. Keep the active row
# for a concurrent committed freeze from a second connection below.
failed=0
db -v a="$app" -v eid="$env" <<'SQL' || failed=1
begin;
select amux.revert_app_environment(:'a',amux.app_environment_source_revision(:'a'),1,
 amux.app_environment_audit(:'a')->>'targetRevision',amux.app_environment_api_evidence(:'a')->>'revision',
 :'eid','dev','run1');
rollback;
SQL
previous=$(db -c "select amux.read_environment_snapshot('$actor','$app','$env')")
# psql waits for the nested session to commit. No scheduling assumptions.
if db -v VERBOSITY=verbose -v previous="$previous" 2>"$scratch/errors" <<SQL
begin isolation level repeatable read;
select frozen from amux.app_environment_cutovers where app_id='$app';
\! psql -XqtA -v ON_ERROR_STOP=1 -c "select amux.freeze_environment_writes('$app','dev','run1','$env',1)"
select amux.assert_snapshot_current('$actor',:'previous');
commit;
SQL
then
  echo 'stale snapshot accepted after emergency freeze' >&2
  exit 1
fi
grep -Eq '40001|PT409' "$scratch/errors" || { cat "$scratch/errors"; exit 1; }
[[ $(db -c "select frozen from amux.app_environment_cutovers where app_id='$app'") = t ]]
[[ $failed == 0 ]]
echo 'ok - pre-B1 active receipt reverts and repeatable read rejects stale approval'
