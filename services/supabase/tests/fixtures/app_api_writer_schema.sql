-- Run as superuser after migrations on isolated CI PG17 only.
-- Invoke from tests/ with: psql -X -f fixtures/app_api_writer_schema.sql
\set ON_ERROR_STOP on
begin;
create role app_api_test_runner;
alter schema app_api_writer rename to test_previous_writer;
create schema app_api_writer authorization app_api_test_runner;
revoke all on schema app_api_writer from public;
set local role app_api_test_runner;
do $$ begin
 if has_database_privilege(current_database(),'CREATE') then raise exception 'unexpected CREATE'; end if;
end $$;
\set provision `sed -n '/^-- PG17 checks/,/^revoke all on schema app_api_writer/p' ../migrations/20261227090000_app_api_enrollment.sql`
:provision
create function app_api_writer.owner_probe() returns boolean language sql as 'select true';
rollback;
