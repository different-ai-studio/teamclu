#!/usr/bin/env bash
# Run once on a disposable, fully migrated PG17 database. The shared fixture
# MUST commit so the other sessions can see it. Discard the database afterward.
set -euo pipefail
[[ "${APP_API_DEFAULT_DISPOSABLE:-}" == 1 ]] || { echo 'Disposable database required' >&2; exit 1; }
cd "$(dirname "$0")/.."
sql() { psql -X -qtA -v ON_ERROR_STOP=1 "$@"; }
sql -f fixtures/app_api_1b.sql
grant_request() {
  cat fixtures/app_api_grant_route.sql
  echo "select pg_temp.grant_route(0,'first',array['00000000-0000-0010-0000-000000000011'::uuid])->>'version';"
}
# The first transaction holds App locks until the independent retry is
# visibly waiting. A single shared reservation must survive commit.
{
  echo 'begin;'
  grant_request
  cat <<'SQL'
do $$ begin
 for i in 1..500 loop
  perform pg_stat_clear_snapshot();
  if exists(select from pg_stat_activity where application_name='grant-retry' and wait_event_type='Lock'
    and pg_backend_pid()=any(pg_blocking_pids(pid))) then return;end if;
  perform pg_sleep(0.01);
 end loop;
 raise exception 'retry did not block on original transaction';
end $$;
commit;
SQL
} | PGAPPNAME=grant-first sql &
first=$!
for _ in {1..100}; do
  if [[ "$(sql -c "select count(*) from pg_stat_activity where application_name='grant-first' and query like 'do %'")" == 1 ]]; then break; fi
  sleep 0.02
done
[[ "$(grant_request | PGAPPNAME=grant-retry sql)" == 1 ]]
wait "$first"
sql <<'SQL'
do $$ begin
 if (select count(*) from amux.app_api_key_jobs)<>1 or
    (select count(*) from amux.app_api_callers)<>1 or
    (select count(*) from amux.app_api_jobs)<>1 or
    (select count(*) from amux.app_api_stage_one_idempotency)<>1 or
    (select generation from amux.app_api_environments where name='receipt-primary')<>1 then
  raise exception 'concurrent replay duplicated work';
 end if;
end $$;
SQL
echo 'Concurrent replay passed'
