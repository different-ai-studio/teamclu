-- Run with pgTAP on an isolated rehearsal or on Hangzhou Dev after the
-- ops_mcp schema and teamclu_dev_ops_mcp login have been provisioned.
-- The test changes no application rows or privileges.
BEGIN;
SELECT plan(11);

SELECT is(current_database(), 'teamclu_platform', 'connected to the platform database');
SELECT ok(
    EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolname = 'teamclu_dev_ops_mcp' AND rolcanlogin AND NOT rolinherit
          AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
          AND NOT rolreplication AND NOT rolbypassrls
    ) AND NOT EXISTS (
        SELECT 1 FROM pg_auth_members WHERE member = to_regrole('teamclu_dev_ops_mcp')
    ),
    'OAuth runtime has a standalone, unprivileged login'
);
SELECT ok(
    has_database_privilege('teamclu_dev_ops_mcp', current_database(), 'CONNECT')
    AND NOT has_database_privilege('teamclu_dev_ops_mcp', current_database(), 'CREATE')
    AND has_schema_privilege('teamclu_dev_ops_mcp', 'ops_mcp', 'USAGE')
    AND has_schema_privilege('teamclu_dev_ops_mcp', 'ops_mcp', 'CREATE'),
    'Runtime can use and create objects in ops_mcp without database-level CREATE'
);

SELECT ok(
    bool_and(has_table_privilege('teamclu_dev_ops_mcp', table_name, privilege)),
    'Runtime has all table privileges on both existing OAuth tables'
)
FROM unnest(ARRAY['ops_mcp.oauth_records', 'ops_mcp.oauth_wecom_states']) AS tables(table_name)
CROSS JOIN unnest(ARRAY[
    'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'
]) AS privileges(privilege);

SELECT ok(
    bool_and(
        c.relowner <> to_regrole('teamclu_dev_ops_mcp')
        AND NOT has_table_privilege(
            'teamclu_dev_ops_mcp', c.oid,
            'SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION, DELETE WITH GRANT OPTION'
        )
    ),
    'Migration owner retains ownership of existing OAuth tables and runtime cannot delegate DML'
)
FROM pg_class AS c
WHERE c.oid IN ('ops_mcp.oauth_records'::regclass, 'ops_mcp.oauth_wecom_states'::regclass);

SELECT ok(
    NOT EXISTS (
        SELECT 1
        FROM (VALUES
            ('r', 'SELECT'), ('r', 'INSERT'), ('r', 'UPDATE'), ('r', 'DELETE'),
            ('r', 'TRUNCATE'), ('r', 'REFERENCES'), ('r', 'TRIGGER'), ('r', 'MAINTAIN'),
            ('S', 'USAGE'), ('S', 'SELECT'), ('S', 'UPDATE'), ('f', 'EXECUTE')
        ) AS expected(kind, privilege)
        WHERE NOT EXISTS (
            SELECT 1
            FROM pg_namespace AS n JOIN pg_default_acl AS d
                ON d.defaclnamespace = n.oid AND d.defaclrole = n.nspowner
            CROSS JOIN LATERAL aclexplode(d.defaclacl) AS a
            WHERE n.nspname = 'ops_mcp' AND d.defaclobjtype::text = expected.kind
                AND a.grantee = to_regrole('teamclu_dev_ops_mcp')
                AND a.privilege_type = expected.privilege AND NOT a.is_grantable
        )
    ),
    'Objects created in ops_mcp by the schema owner grant runtime access automatically'
);

SELECT ok(
    NOT EXISTS (
        SELECT 1
        FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('ops_mcp', 'information_schema') AND n.nspname !~ '^pg_'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND has_schema_privilege('teamclu_dev_ops_mcp', n.oid, 'USAGE')
          AND (
              has_table_privilege('teamclu_dev_ops_mcp', c.oid,
                                  'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
              OR has_any_column_privilege('teamclu_dev_ops_mcp', c.oid,
                                           'SELECT, INSERT, UPDATE, REFERENCES')
          )
    ),
    'OAuth runtime has no effective table or column access outside of its schema'
);

SELECT ok(
    NOT EXISTS (
        SELECT 1
        FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND n.nspname NOT IN ('ops_mcp', 'information_schema') AND n.nspname !~ '^pg_'
          AND has_schema_privilege('teamclu_dev_ops_mcp', n.oid, 'USAGE')
          AND has_function_privilege('teamclu_dev_ops_mcp', p.oid, 'EXECUTE')
    ),
    'Runtime cannot call application SECURITY DEFINER routines outside ops_mcp'
);

SELECT ok(
    NOT has_schema_privilege('teamclu_dev_studio_reader', 'ops_mcp', 'USAGE')
    AND NOT has_table_privilege('teamclu_dev_studio_reader', 'ops_mcp.oauth_records', 'SELECT')
    AND NOT has_table_privilege('teamclu_dev_studio_reader', 'ops_mcp.oauth_wecom_states', 'SELECT'),
    'Dev Studio cannot read the OAuth state schema or either table'
);

SELECT ok(
    bool_and(
        NOT has_schema_privilege(role_name, 'ops_mcp', 'USAGE')
        AND NOT has_table_privilege(role_name, 'ops_mcp.oauth_records', 'SELECT, INSERT, UPDATE, DELETE')
        AND NOT has_table_privilege(role_name, 'ops_mcp.oauth_wecom_states', 'SELECT, INSERT, UPDATE, DELETE')
    ),
    'Supabase Data API roles cannot read or modify OAuth state'
)
FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS check_role(role_name);

SELECT ok(
    NOT EXISTS (
        SELECT 1 FROM pg_namespace AS n
        CROSS JOIN LATERAL aclexplode(n.nspacl) AS a
        WHERE n.nspname = 'ops_mcp' AND a.grantee = 0
    ) AND NOT EXISTS (
        SELECT 1 FROM pg_class AS c
        CROSS JOIN LATERAL aclexplode(c.relacl) AS a
        WHERE c.oid IN ('ops_mcp.oauth_records'::regclass, 'ops_mcp.oauth_wecom_states'::regclass)
          AND a.grantee = 0
    ),
    'OAuth state schema and tables do not grant any privileges to PUBLIC'
);

SELECT * FROM finish();
ROLLBACK;
