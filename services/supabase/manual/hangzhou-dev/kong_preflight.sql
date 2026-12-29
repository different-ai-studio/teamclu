-- Read-only. Compare with the intended dev instance and connection budget.
select current_database(), session_user, current_user, current_schema(), version(),
  current_setting('max_connections')::int as max_connections,
  current_setting('superuser_reserved_connections')::int as reserved_superuser,
  current_setting('reserved_connections',true) as reserved,
  (select count(*) from pg_stat_activity where backend_type='client backend') as clients,
  current_setting('pgrst.db_schemas',true) as session_exposure;
select extname, extversion, extnamespace::regnamespace from pg_extension order by 1;
select nspname, nspowner::regrole, nspacl from pg_namespace
where nspname !~ '^pg_' order by 1;
select defaclrole::regrole, defaclnamespace::regnamespace, defaclobjtype, defaclacl
from pg_default_acl order by 1,2,3;
select rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication,
       rolbypassrls, rolinherit, rolconnlimit, roleid::regrole, admin_option,
       inherit_option, set_option
from pg_roles left join pg_auth_members on member=pg_roles.oid
where rolname in ('kong_app_internal_runtime','kong_app_internal_migrator',current_user);
