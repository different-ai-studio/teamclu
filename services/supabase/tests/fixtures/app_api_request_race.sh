#!/usr/bin/env bash
# Committed fixtures! Only run against a fresh disposable migrated database.
set -euo pipefail
[[ ${APP_API_DISPOSABLE_DB:-} == yes ]] || { echo "Set APP_API_DISPOSABLE_DB=yes for a disposable database" >&2; exit 2; }
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'if [[ $? != 0 ]]; then cat "$work"/*.log >&2; fi; rm -rf "$work"' EXIT
client() { psql -X -qtA -v ON_ERROR_STOP=1 "$@"; }
# Keep writer open until the decision session demonstrably blocks on it.
client -v lockfile="$work/locked" >"$work/writer.log" 2>&1 <<'SQL' &
begin;
\i fixtures/app_api_catalog.sql
\set c '00000000-0000-0010-0000-000000000013'
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,app_code,fc_status)
 values(:'c',:'team','00000000-0000-0010-0000-000000000401','Extra','extra','static_web',:'team','a-7m2q9vx4n8a8','live');
select pg_temp.catalog('draft',pg_temp.draft(0,'first')) d \gset
select pg_temp.catalog('publish',pg_temp.publish(:'d'));
select id op from amux.app_api_operations where app_id=:'b' and path='/internal/api/v1/items' \gset
select amux.app_api_operation(:'admin','grant',:'b',
 jsonb_build_object('gatewayEnvironmentId',:'env','operationId',:'op','callerAppId',:'a',
 'expectedBindingVersion',0,'expectedRouteVersion',0,'idempotencyKey','grant'),jsonb_build_object(:'a','synthetic')) grant_result \gset
select amux.app_api_requests(:'admin','create',:'a',jsonb_build_object('gatewayEnvironmentId',:'env',
 'targetAppId',:'b','purpose','race','operationIds',jsonb_build_array(:'op'),'idempotencyKey','race')) r \gset
select amux.app_api_requests(:'admin','inbox',:'b',jsonb_build_object('gatewayEnvironmentId',:'env'))#>>'{items,0,previewToken}' token \gset
commit;
begin;
-- A full replacement of a managed route must fail, even at its current version.
savepoint legacy;
\set ON_ERROR_STOP off
select amux.app_api_default_put_route(:'admin',:'env',:'b',(:'grant_result'::jsonb->>'routeId')::uuid,1,
 jsonb_build_object('method','GET','path','/internal/api/v1/items','enabled',true,'callerAppIds',jsonb_build_array(:'c')),
 'replace',jsonb_build_object(:'c','synthetic'));
\set ON_ERROR_STOP on
\set legacy_state :SQLSTATE
rollback to legacy;
select :'legacy_state'='PT409' as fenced \gset
\if :fenced
\else
  do $$begin raise exception 'unfenced legacy PUT'; end $$;
\endif
select amux.app_api_operation(:'admin','grant',:'b',
 jsonb_build_object('gatewayEnvironmentId',:'env','operationId',:'op','callerAppId',:'c',
 'expectedBindingVersion',1,'expectedRouteVersion',1,'idempotencyKey','grant-other'),jsonb_build_object(:'c','synthetic'));
select amux.app_api_operation(:'admin','revoke',:'b',
 jsonb_build_object('gatewayEnvironmentId',:'env','operationId',:'op','callerAppId',:'a',
 'expectedBindingVersion',1,'expectedRouteVersion',2,'idempotencyKey','revoke'),'{}');
\o :lockfile
select jsonb_build_object('gatewayEnvironmentId',:'env','callerAppId',:'a','requestId',:'r'::jsonb->'id',
 'approvedOperationIds',jsonb_build_array(:'op'),'expectedVersion',1,'previewToken',:'token','idempotencyKey','decision');
\o
do $$
begin
 for i in 1..200 loop
  perform pg_stat_clear_snapshot();
  if exists(select from pg_stat_activity where application_name='request_race' and pg_backend_pid()=any(pg_blocking_pids(pid))) then return; end if;
  perform pg_sleep(0.05);
 end loop;
 raise exception 'decision never blocked';
end $$;
commit;
SQL
writer=$!
for i in {1..200}; do [[ -s "$work/locked" ]] && break; kill -0 "$writer"; sleep 0.05; done
[[ -s "$work/locked" ]]
if PGAPPNAME=request_race client -v decision="$(cat "$work/locked")" >"$work/result.log" 2>&1 <<'SQL'
\set VERBOSITY verbose
select amux.app_api_requests('00000000-0000-0010-0000-000000000201','decision',
 '00000000-0000-0010-0000-000000000012',:'decision','{"00000000-0000-0010-0000-000000000011":"synthetic"}');
SQL
then echo 'stale approval succeeded'; exit 1; fi
wait "$writer"
grep -q 'app_api_route_managed' "$work/writer.log"
grep -q 'PT409: app_api_version_conflict' "$work/result.log"
client <<'SQL'
do $$
begin
 if (select array_agg(caller_app_id) from amux.app_api_stage_one_route_callers c join amux.app_api_stage_one_routes r on r.id=c.route_id
     where target_app_id='00000000-0000-0010-0000-000000000012') is distinct from array['00000000-0000-0010-0000-000000000013'::uuid]
 or not exists(select from amux.app_api_requests where status='pending') then raise exception 'lost update'; end if;
end $$;
SQL
echo 'ok - managed PUT fenced, stale approval rejected, unrelated caller retained'
