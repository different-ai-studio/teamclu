-- Run once as DBA with psql -v environment_id=<approved Hangzhou dev UUID>.
-- Provision SCRAM credentials separately using the approved Secret workflow.
-- This script deliberately leaves the new login without a password.
\set ON_ERROR_STOP on
begin;
create role teamclu_app_api_key_writer login noinherit nosuperuser nocreatedb nocreaterole
 noreplication nobypassrls connection limit 3;
alter role teamclu_app_api_key_writer set search_path=pg_catalog;
alter role teamclu_app_api_key_writer set statement_timeout='5s';
insert into amux.app_api_writer_scope values('teamclu_app_api_key_writer',:'environment_id'::uuid);
grant usage on schema app_api_writer to teamclu_app_api_key_writer;
grant execute on function app_api_writer.app_api_key_claim(text,integer),
 app_api_writer.app_api_key_complete(uuid,uuid,text,text),app_api_writer.app_api_key_fail(uuid,uuid,text)
 to teamclu_app_api_key_writer;
do $$ begin
 if has_schema_privilege('teamclu_app_api_key_writer','amux','USAGE')
 or has_schema_privilege('teamclu_app_api_key_writer','public','CREATE')
 or exists(select from pg_auth_members where member='teamclu_app_api_key_writer'::regrole)
 or exists(select from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname in ('amux','public','auth','storage') and c.relkind in ('r','p','v','m')
  and has_schema_privilege('teamclu_app_api_key_writer',n.oid,'USAGE')
  -- Ignore only pgTAP's own public introspection views on CI databases.
  and not exists(select from pg_depend d join pg_extension e on e.oid=d.refobjid
   where d.classid='pg_class'::regclass and d.objid=c.oid and d.deptype='e' and e.extname='pgtap'
    and c.relname in ('tap_funky','pg_all_foreign_keys'))
  and has_any_column_privilege('teamclu_app_api_key_writer',c.oid,'SELECT,INSERT,UPDATE,REFERENCES')) then
  raise exception 'unexpected public privilege for app api writer';
 end if;
end $$;
commit;
