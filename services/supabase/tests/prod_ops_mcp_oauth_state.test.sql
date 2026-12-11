begin;

select plan(8);
select * from skip('Requires the Hangzhou platform migration fixture', 8)
where not (current_database() = 'teamclu_platform'
  and (current_setting('application_name') = 'teamclu-db-migrate-psql'
       or to_regrole('teamclu_prod_ops_mcp') is not null));

select ok(
  exists (
    select 1 from pg_roles r
    where rolname = 'teamclu_prod_ops_mcp' and rolcanlogin and not rolinherit
      and not (rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls)
      and not exists (select 1 from pg_auth_members where member = r.oid)
  ),
  'The OAuth service login cannot assume other roles'
) where current_database() = 'teamclu_platform'
  and (current_setting('application_name') = 'teamclu-db-migrate-psql'
       or to_regrole('teamclu_prod_ops_mcp') is not null);

select ok(
  exists (
    select 1 from pg_namespace
    where nspname = 'ops_mcp' and pg_get_userbyid(nspowner) = 'teamclu_platform_admin'
  ),
  'The approved migration owner owns the private OAuth schema'
) where current_database() = 'teamclu_platform'
  and (current_setting('application_name') = 'teamclu-db-migrate-psql'
       or to_regrole('teamclu_prod_ops_mcp') is not null);

select ok(
  has_schema_privilege(to_regrole('teamclu_prod_ops_mcp')::oid, to_regnamespace('ops_mcp')::oid, 'USAGE')
    and has_schema_privilege(to_regrole('teamclu_prod_ops_mcp')::oid, to_regnamespace('ops_mcp')::oid, 'CREATE')
    and not has_schema_privilege(to_regrole('teamclu_prod_ops_mcp')::oid, to_regnamespace('ops_mcp')::oid,
        'USAGE WITH GRANT OPTION, CREATE WITH GRANT OPTION'),
  'The login can fully use the OAuth schema without delegating its privileges'
) where current_database() = 'teamclu_platform'
  and (current_setting('application_name') = 'teamclu-db-migrate-psql'
       or to_regrole('teamclu_prod_ops_mcp') is not null);

select ok(
  (
    select count(*) = 2 and bool_and(pg_get_userbyid(c.relowner) = 'teamclu_platform_admin')
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'ops_mcp' and c.relname in ('oauth_records', 'oauth_wecom_states') and c.relkind = 'r'
  ),
  'The OAuth store has both migration-owned tables'
) where current_database() = 'teamclu_platform'
  and (current_setting('application_name') = 'teamclu-db-migrate-psql'
       or to_regrole('teamclu_prod_ops_mcp') is not null);

select ok(
  (
    select bool_and(
      has_table_privilege(to_regrole('teamclu_prod_ops_mcp')::oid, rel, privilege)
      and not has_table_privilege(to_regrole('teamclu_prod_ops_mcp')::oid, rel, privilege || ' WITH GRANT OPTION')
    )
    from unnest(array[to_regclass('ops_mcp.oauth_records'),to_regclass('ops_mcp.oauth_wecom_states')]) t(rel)
    cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p(privilege)
  ),
  'Existing OAuth tables grant full nondelegable privileges to the runtime'
) where current_database() = 'teamclu_platform'
  and (current_setting('application_name') = 'teamclu-db-migrate-psql'
       or to_regrole('teamclu_prod_ops_mcp') is not null);

select ok(
  (
    select count(distinct d.defaclobjtype) = 3 and bool_and(not a.is_grantable)
    from pg_default_acl d cross join lateral aclexplode(d.defaclacl) a
    where d.defaclnamespace = to_regnamespace('ops_mcp')::oid
      and d.defaclrole = to_regrole('teamclu_platform_admin')::oid
      and d.defaclobjtype in ('r', 'S', 'f')
      and a.grantee = to_regrole('teamclu_prod_ops_mcp')::oid
  ),
  'Only the approved creator sets matching schema-local default ACLs'
) where current_database() = 'teamclu_platform'
  and (current_setting('application_name') = 'teamclu-db-migrate-psql'
       or to_regrole('teamclu_prod_ops_mcp') is not null);

select ok(
  not has_schema_privilege(to_regrole('teamclu_prod_ops_mcp')::oid, to_regnamespace('net')::oid, 'USAGE')
    and not has_schema_privilege(to_regrole('teamclu_prod_ops_mcp')::oid, to_regnamespace('_selfhost')::oid, 'USAGE')
    and not has_database_privilege(to_regrole('teamclu_prod_ops_mcp')::oid, current_database(), 'CREATE'),
  'The OAuth login cannot enter net or the platform ledger schema or create schemas'
) where current_database() = 'teamclu_platform'
  and (current_setting('application_name') = 'teamclu-db-migrate-psql'
       or to_regrole('teamclu_prod_ops_mcp') is not null);

select ok(
  not has_schema_privilege(to_regrole('teamclu_studio_reader')::oid, to_regnamespace('ops_mcp')::oid, 'USAGE')
    and not exists (
      select 1 from pg_namespace n cross join lateral aclexplode(n.nspacl) a
      where n.nspname = 'ops_mcp' and a.grantee = 0
    ),
  'Studio and PUBLIC have no access to the OAuth schema'
) where current_database() = 'teamclu_platform'
  and (current_setting('application_name') = 'teamclu-db-migrate-psql'
       or to_regrole('teamclu_prod_ops_mcp') is not null);

select * from finish();
rollback;
