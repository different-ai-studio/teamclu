-- Run with pgTAP on an isolated rehearsal or on Hangzhou Dev after the
-- OAuth schema and teamclu_dev_ops_mcp_oauth login have been provisioned.
-- The test changes no application rows or privileges.
BEGIN;
SELECT plan(10);

SELECT is(current_database(), 'teamclu_platform', 'connected to the platform database');
SELECT ok(
    EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolname = 'teamclu_dev_ops_mcp_oauth' AND rolcanlogin AND NOT rolinherit
          AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
          AND NOT rolreplication AND NOT rolbypassrls
    ) AND NOT EXISTS (
        SELECT 1 FROM pg_auth_members WHERE member = to_regrole('teamclu_dev_ops_mcp_oauth')
    ),
    'OAuth runtime has a standalone, unprivileged login'
);
SELECT ok(
    has_database_privilege('teamclu_dev_ops_mcp_oauth', current_database(), 'CONNECT')
    AND NOT has_database_privilege('teamclu_dev_ops_mcp_oauth', current_database(), 'CREATE')
    AND has_schema_privilege('teamclu_dev_ops_mcp_oauth', 'ops_mcp_oauth', 'USAGE')
    AND NOT has_schema_privilege('teamclu_dev_ops_mcp_oauth', 'ops_mcp_oauth', 'CREATE'),
    'OAuth runtime can connect and resolve its schema without database or schema DDL'
);

SELECT ok(
    count(*) = 2 AND bool_and(
        has_table_privilege('teamclu_dev_ops_mcp_oauth', c.oid, 'SELECT')
        AND has_table_privilege('teamclu_dev_ops_mcp_oauth', c.oid, 'INSERT')
        AND has_table_privilege('teamclu_dev_ops_mcp_oauth', c.oid, 'UPDATE')
            = (c.relname = 'records')
        AND has_table_privilege('teamclu_dev_ops_mcp_oauth', c.oid, 'DELETE')
    ),
    'OAuth runtime can read, insert and delete both tables, and update records'
)
FROM pg_class AS c
WHERE c.oid IN ('ops_mcp_oauth.records'::regclass, 'ops_mcp_oauth.wecom_states'::regclass);

SELECT ok(
    count(*) = 2 AND bool_and(
        c.relowner <> to_regrole('teamclu_dev_ops_mcp_oauth')
        AND NOT has_table_privilege(
            'teamclu_dev_ops_mcp_oauth', c.oid, 'TRUNCATE, REFERENCES, TRIGGER, MAINTAIN'
        )
        AND NOT has_table_privilege(
            'teamclu_dev_ops_mcp_oauth', c.oid,
            'SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION, DELETE WITH GRANT OPTION'
        )
    ),
    'Runtime cannot own either OAuth table, delegate DML, truncate, or install triggers'
)
FROM pg_class AS c
WHERE c.oid IN ('ops_mcp_oauth.records'::regclass, 'ops_mcp_oauth.wecom_states'::regclass);

SELECT ok(
    NOT EXISTS (
        SELECT 1
        FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('ops_mcp_oauth', 'information_schema') AND n.nspname !~ '^pg_'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND has_schema_privilege('teamclu_dev_ops_mcp_oauth', n.oid, 'USAGE')
          AND (
              has_table_privilege('teamclu_dev_ops_mcp_oauth', c.oid,
                                  'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
              OR has_any_column_privilege('teamclu_dev_ops_mcp_oauth', c.oid,
                                           'SELECT, INSERT, UPDATE, REFERENCES')
          )
    ),
    'OAuth runtime has no effective table or column access outside of its schema'
);

SELECT ok(
    NOT EXISTS (
        SELECT 1
        FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND has_schema_privilege('teamclu_dev_ops_mcp_oauth', n.oid, 'USAGE')
          AND has_function_privilege('teamclu_dev_ops_mcp_oauth', p.oid, 'EXECUTE')
    ),
    'OAuth runtime cannot call application SECURITY DEFINER routines'
);

SELECT ok(
    NOT has_schema_privilege('teamclu_dev_studio_reader', 'ops_mcp_oauth', 'USAGE')
    AND NOT has_table_privilege('teamclu_dev_studio_reader', 'ops_mcp_oauth.records', 'SELECT')
    AND NOT has_table_privilege('teamclu_dev_studio_reader', 'ops_mcp_oauth.wecom_states', 'SELECT'),
    'Dev Studio cannot read the OAuth state schema or either table'
);

SELECT ok(
    bool_and(
        NOT has_schema_privilege(role_name, 'ops_mcp_oauth', 'USAGE')
        AND NOT has_table_privilege(role_name, 'ops_mcp_oauth.records', 'SELECT, INSERT, UPDATE, DELETE')
        AND NOT has_table_privilege(role_name, 'ops_mcp_oauth.wecom_states', 'SELECT, INSERT, UPDATE, DELETE')
    ),
    'Supabase Data API roles cannot read or modify OAuth state'
)
FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS check_role(role_name);

SELECT ok(
    NOT EXISTS (
        SELECT 1 FROM pg_namespace AS n
        CROSS JOIN LATERAL aclexplode(n.nspacl) AS a
        WHERE n.nspname = 'ops_mcp_oauth' AND a.grantee = 0
    ) AND NOT EXISTS (
        SELECT 1 FROM pg_class AS c
        CROSS JOIN LATERAL aclexplode(c.relacl) AS a
        WHERE c.oid IN ('ops_mcp_oauth.records'::regclass, 'ops_mcp_oauth.wecom_states'::regclass)
          AND a.grantee = 0
    ),
    'OAuth state schema and tables do not grant any privileges to PUBLIC'
);

SELECT * FROM finish();
ROLLBACK;
