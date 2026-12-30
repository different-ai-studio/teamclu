-- Rehearse the old catalog constraint inside a rolled-back transaction.
begin;
select no_plan();
\i fixtures/app_api_catalog.sql
drop trigger if exists reject_legacy_probe on amux.app_api_operations;
drop function if exists amux.app_api_reject_legacy_probe();
alter table amux.app_api_operations drop constraint app_api_operations_path_check,
 add constraint app_api_operations_path_check check (path like '/internal/api/v1/%');
insert into amux.app_api_operations(app_id,method,path)
 values (:'b','GET','/internal/api/v1/teamclu-readiness') returning id old_op \gset
\i ../migrations/20261231105000_app_api_origin_paths.sql
select is((select path from amux.app_api_operations where id=:'old_op'),'/internal/api/v1/teamclu-readiness',
 'existing catalog entry preserved');
update amux.app_api_operations set retired_at=now() where id=:'old_op';
select ok((select retired_at is not null from amux.app_api_operations where id=:'old_op'),'old row can be retired');
select throws_ok(format('insert into amux.app_api_operations(app_id,method,path) values (%L,''GET'',''/internal/api/v1/teamclu-readiness'')',:'b'),
 '23514',null,'old probe cannot be registered again');
select * from finish();
rollback;
