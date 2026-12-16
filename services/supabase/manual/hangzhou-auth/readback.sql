-- Run against each verified Hangzhou Platform database before and after a role
-- change. This query reads catalog metadata and effective permissions only.
begin read only;

select current_database() as database_name, session_user, current_user,
       pg_is_in_recovery() as is_replica;

select login.rolname as migration_login, login.rolcanlogin, login.rolbypassrls,
       pg_has_role(login.oid, auth_owner.oid, 'USAGE') as inherits_auth_owner,
       pg_has_role(login.oid, auth_owner.oid, 'SET') as can_assume_auth_owner,
       pg_has_role(login.oid, auth_owner.oid, 'MEMBER WITH ADMIN OPTION') as can_grant_auth_owner
  from pg_roles login
 cross join pg_roles auth_owner
 where login.rolname = 'teamclu_platform_admin' and auth_owner.rolname = 'supabase_auth_admin';

select c.oid::regclass as relation, pg_get_userbyid(c.relowner) as owner,
       c.relrowsecurity, c.relforcerowsecurity,
       count(*) filter (where has_column_privilege(r.oid, c.oid, a.attnum, 'SELECT')) as selectable_columns,
       count(*) filter (where has_column_privilege(r.oid, c.oid, a.attnum, 'INSERT')) as insertable_columns,
       count(*) filter (where has_column_privilege(r.oid, c.oid, a.attnum, 'UPDATE')) as updatable_columns,
       has_table_privilege(r.oid, c.oid, 'DELETE') as can_delete
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
 cross join pg_roles r
 where n.nspname = 'auth' and c.relname in ('users', 'sessions', 'refresh_tokens')
   and r.rolname = 'teamclu_platform_admin'
 group by c.oid, r.oid
 order by c.oid::regclass::text;

select f.signature, pg_get_userbyid(p.proowner) as owner, p.prosecdef,
       md5(p.prosrc) as body_md5,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon_execute,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_execute,
       has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role_execute
  from (values ('amux.join_team_by_link(text)'),
               ('amux.join_public_team(uuid,uuid)'),
               ('amux.ensure_member_identity(uuid,uuid)'),
               ('amux.is_org_staff_actor(uuid,uuid)'),
               ('amux.ensure_joiner_identity(uuid,uuid)'),
               ('teamclu_private.ensure_joiner_identity(uuid,uuid)'),
               ('auth._create_sso_auth_user(uuid,text)')) as f(signature)
  left join pg_proc p on p.oid = to_regprocedure(f.signature)
 order by f.signature;

commit;
