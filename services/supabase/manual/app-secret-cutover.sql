-- psql -X -v writers_drained=yes -v check_id=... -f app-secret-cutover.sql
-- See docs/runbooks/app-secret-a2.md. Run from a fresh owner session.
\set ON_ERROR_STOP on
begin isolation level read committed;
set local lock_timeout='3s';
\ir app-secret-cutover-functions.psql
select pg_temp.cutover(:'writers_drained'='yes', :'check_id');
commit;
