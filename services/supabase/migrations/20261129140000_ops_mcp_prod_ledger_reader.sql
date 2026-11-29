-- Hangzhou platform only. Provision the standalone login and its password
-- separately through the approved RDS credential handoff before this Job.
-- Set its per-database default_transaction_read_only=on and search_path=pg_catalog.
-- The migration runner needs GRANT OPTION on the schema and ledger columns.
-- Never change shared PUBLIC grants here. Abort if they expose other objects.
DO $ops_mcp$
DECLARE
    reader oid := to_regrole('teamclu_mcp_reader');
    ledger regclass := to_regclass('_selfhost.schema_migrations');
BEGIN
    IF current_database() <> 'teamclu_platform' THEN
        RETURN;
    END IF;

    IF ledger IS NULL THEN
        RAISE EXCEPTION 'TeamClu platform migration ledger is absent';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_roles
        WHERE oid = reader AND rolcanlogin AND NOT rolinherit AND NOT rolsuper
          AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
    ) OR EXISTS (
        SELECT 1 FROM pg_auth_members WHERE member = reader
    ) THEN
        RAISE EXCEPTION 'Provision teamclu_mcp_reader as a standalone, unprivileged login before applying';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_db_role_setting AS s
        JOIN pg_database AS d ON d.oid = s.setdatabase
        WHERE s.setrole = reader AND d.datname = current_database()
          AND s.setconfig @> ARRAY['default_transaction_read_only=on', 'search_path=pg_catalog']
    ) THEN
        RAISE EXCEPTION 'teamclu_mcp_reader requires read-only and pg_catalog settings on teamclu_platform';
    END IF;

    GRANT USAGE ON SCHEMA _selfhost TO teamclu_mcp_reader;
    GRANT SELECT (filename, applied_at) ON _selfhost.schema_migrations TO teamclu_mcp_reader;

    IF NOT has_schema_privilege(reader, '_selfhost', 'USAGE')
       OR NOT has_column_privilege(reader, ledger, 'filename', 'SELECT')
       OR NOT has_column_privilege(reader, ledger, 'applied_at', 'SELECT')
       OR has_schema_privilege(reader, '_selfhost', 'USAGE WITH GRANT OPTION')
       OR has_column_privilege(reader, ledger, 'filename', 'SELECT WITH GRANT OPTION')
       OR has_column_privilege(reader, ledger, 'applied_at', 'SELECT WITH GRANT OPTION')
       OR has_table_privilege(reader, ledger, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
       OR has_any_column_privilege(reader, ledger, 'INSERT, UPDATE, REFERENCES')
       OR EXISTS (
           SELECT 1 FROM pg_attribute
           WHERE attrelid = ledger AND attnum > 0 AND NOT attisdropped
             AND attname NOT IN ('filename', 'applied_at')
             AND has_column_privilege(reader, ledger, attnum, 'SELECT')
       ) THEN
        RAISE EXCEPTION 'Unexpected teamclu_mcp_reader migration ledger privileges';
    END IF;

    IF has_database_privilege(reader, current_database(), 'CREATE')
       OR EXISTS (
           SELECT 1 FROM pg_namespace AS n
           WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
             AND has_schema_privilege(reader, n.oid, 'CREATE')
       ) OR EXISTS (
           SELECT 1
           FROM pg_class AS c
           JOIN pg_namespace AS n ON n.oid = c.relnamespace
           WHERE c.oid <> ledger AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
             AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
             AND has_schema_privilege(reader, n.oid, 'USAGE')
             AND (
                 has_table_privilege(reader, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
                 OR has_any_column_privilege(reader, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
             )
       ) OR EXISTS (
           SELECT 1
           FROM pg_class AS c
           JOIN pg_namespace AS n ON n.oid = c.relnamespace
           WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
             AND has_schema_privilege(reader, n.oid, 'USAGE')
             -- The planner can reorder WHERE conditions. Only invoke the
             -- sequence-specific privilege function for sequence OIDs.
             AND CASE WHEN c.relkind = 'S'
                 THEN has_sequence_privilege(reader, c.oid, 'USAGE, SELECT, UPDATE')
                 ELSE false END
       ) OR EXISTS (
           SELECT 1
           FROM pg_proc AS p
           JOIN pg_namespace AS n ON n.oid = p.pronamespace
           WHERE p.prosecdef
             AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
             AND has_schema_privilege(reader, n.oid, 'USAGE')
             AND has_function_privilege(reader, p.oid, 'EXECUTE')
       ) THEN
        RAISE EXCEPTION 'teamclu_mcp_reader has effective privileges outside the migration ledger';
    END IF;
END
$ops_mcp$;
