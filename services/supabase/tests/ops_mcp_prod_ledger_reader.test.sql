-- Run the production branch of this test on an isolated database named
-- teamclu_platform after applying 20261129140000_ops_mcp_prod_ledger_reader.sql.
BEGIN;
SELECT current_database() = 'teamclu_platform' AS is_mcp_platform \gset
\if :is_mcp_platform
SELECT plan(8);

SELECT ok(
    EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolname = 'teamclu_mcp_reader' AND rolcanlogin AND NOT rolinherit
          AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
          AND NOT rolreplication AND NOT rolbypassrls
    ) AND NOT EXISTS (
        SELECT 1 FROM pg_auth_members WHERE member = to_regrole('teamclu_mcp_reader')
    ),
    'MCP reader is a standalone login without elevated attributes'
);
SELECT ok(
    EXISTS (
        SELECT 1
        FROM pg_db_role_setting AS s JOIN pg_database AS d ON d.oid = s.setdatabase
        WHERE s.setrole = to_regrole('teamclu_mcp_reader') AND d.datname = current_database()
          AND s.setconfig @> ARRAY['default_transaction_read_only=on', 'search_path=pg_catalog']
    ),
    'MCP reader defaults to read-only mode and pg_catalog on the platform database'
);
SELECT ok(
    has_schema_privilege('teamclu_mcp_reader', '_selfhost', 'USAGE')
    AND NOT has_schema_privilege('teamclu_mcp_reader', '_selfhost', 'CREATE'),
    'MCP reader can resolve the ledger schema without creating objects'
);
SELECT ok(
    has_column_privilege('teamclu_mcp_reader', '_selfhost.schema_migrations', 'filename', 'SELECT')
    AND has_column_privilege('teamclu_mcp_reader', '_selfhost.schema_migrations', 'applied_at', 'SELECT')
    AND NOT has_column_privilege('teamclu_mcp_reader', '_selfhost.schema_migrations', 'filename', 'SELECT WITH GRANT OPTION')
    AND NOT has_column_privilege('teamclu_mcp_reader', '_selfhost.schema_migrations', 'applied_at', 'SELECT WITH GRANT OPTION'),
    'MCP reader has nondelegable SELECT on the two ledger columns'
);
SELECT ok(
    NOT has_table_privilege('teamclu_mcp_reader', '_selfhost.schema_migrations',
                            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
    AND NOT has_any_column_privilege('teamclu_mcp_reader', '_selfhost.schema_migrations',
                                     'INSERT, UPDATE, REFERENCES')
    AND NOT EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = '_selfhost.schema_migrations'::regclass
          AND attnum > 0 AND NOT attisdropped AND attname NOT IN ('filename', 'applied_at')
          AND has_column_privilege('teamclu_mcp_reader', attrelid, attnum, 'SELECT')
    ),
    'MCP reader has no table-level grants, column writes, or extra ledger column reads'
);
SELECT ok(
    NOT EXISTS (
        SELECT 1 FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
        WHERE c.oid <> '_selfhost.schema_migrations'::regclass
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND has_schema_privilege('teamclu_mcp_reader', n.oid, 'USAGE')
          AND (
              has_table_privilege('teamclu_mcp_reader', c.oid,
                                  'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
              OR has_any_column_privilege('teamclu_mcp_reader', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
          )
    ),
    'MCP reader has no effective access to other application relations'
);
SELECT ok(
    NOT EXISTS (
        SELECT 1 FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND has_schema_privilege('teamclu_mcp_reader', n.oid, 'USAGE')
          AND has_function_privilege('teamclu_mcp_reader', p.oid, 'EXECUTE')
    ),
    'MCP reader cannot execute an application SECURITY DEFINER routine'
);
SELECT ok(
    has_table_privilege('teamclu_mcp_reader', 'pg_catalog.pg_attribute', 'SELECT'),
    'MCP reader can use the fixed pg_attribute query for ledger column metadata'
);
\else
SELECT plan(1);
SELECT ok(
    NOT coalesce(has_column_privilege(to_regrole('teamclu_mcp_reader')::oid,
       to_regclass('_selfhost.schema_migrations')::oid, 'applied_at', 'SELECT'), false),
    'the Hangzhou-specific grant is absent outside teamclu_platform'
);
\endif
SELECT * FROM finish();
ROLLBACK;
