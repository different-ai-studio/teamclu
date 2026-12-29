-- The standard CI migration path must never install dev-only accounts.
-- The isolated harness enables the positive suite before and after Kong bootstrap.
begin;
create extension if not exists pgtap;
set local search_path = public, extensions, pg_catalog;
select no_plan();
\if :{?kong_rehearsal}
select has_schema('kong_app_internal', 'gateway schema provisioned');
select ok(not has_schema_privilege(r, 'kong_app_internal', 'USAGE'), r || ' cannot access Kong')
from unnest(array['anon','authenticated','service_role','authenticator']) r;
select ok(not has_schema_privilege(r, 'amux', 'USAGE') and
          not has_database_privilege(r, current_database(), 'CREATE') and
          not exists (select from pg_auth_members where member = r::regrole),
          r || ' has no business access, database CREATE or memberships')
from unnest(array['kong_app_internal_runtime','kong_app_internal_migrator']) r;
select ok(not exists (select from pg_auth_members
          where roleid in ('kong_app_internal_migrator'::regrole,'kong_app_internal_runtime'::regrole)
          and (member <> 'teamclu_dev_dms_admin'::regrole or set_option or inherit_option)),
          'DBA retains no explicit SET or INHERIT and no other account is a member');
select ok(not has_schema_privilege('kong_app_internal_runtime','kong_app_internal','CREATE'),
          'runtime cannot create gateway objects');
set local role kong_app_internal_migrator;
create table kong_app_internal.acl_probe(id bigserial);
create function kong_app_internal.probe() returns int language sql as 'select 1';
reset role;
select ok(has_function_privilege('kong_app_internal_runtime','kong_app_internal.probe()', 'EXECUTE')
          and not has_function_privilege('authenticated','kong_app_internal.probe()', 'EXECUTE'),
          'function defaults exclude PUBLIC');
select ok(not exists (
  select from pg_class where relnamespace = 'kong_app_internal'::regnamespace
  and relkind in ('r','p') and (relowner <> 'kong_app_internal_migrator'::regrole
    or has_table_privilege('kong_app_internal_runtime',oid,'TRUNCATE,TRIGGER,REFERENCES')
    or has_table_privilege('service_role',oid,'SELECT,INSERT,UPDATE,DELETE'))
), 'owner and table permissions');
set local role kong_app_internal_runtime;
insert into kong_app_internal.acl_probe default values;
update kong_app_internal.acl_probe set id=2;
delete from kong_app_internal.acl_probe where id=2;
reset role;
\else
select hasnt_schema('kong_app_internal', 'shared migrations exclude dev gateway');
\endif
select * from finish();
rollback;
