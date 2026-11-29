-- Run as an authorized deployment role in one transaction. No credentials in SQL.
-- Keep TeamClu ledger permissions separate from the existing Studio login.
DO $preflight$
BEGIN
    IF current_database() NOT IN ('teamclu_test', 'teamclu_mcp_restricted_test') THEN
        RAISE EXCEPTION 'Unexpected database for TeamClu ledger reader';
    END IF;
    IF to_regclass('_selfhost.schema_migrations') IS NULL THEN
        RAISE EXCEPTION 'TeamClu migration ledger is absent';
    END IF;
END
$preflight$;

DO $create_role$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'teamclu_mcp_reader') THEN
        CREATE ROLE teamclu_mcp_reader;
    END IF;
END
$create_role$;
ALTER ROLE teamclu_mcp_reader LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
    NOREPLICATION NOBYPASSRLS;
ALTER ROLE teamclu_mcp_reader SET default_transaction_read_only = on;
ALTER ROLE teamclu_mcp_reader SET search_path = pg_catalog;
GRANT USAGE ON SCHEMA _selfhost TO teamclu_mcp_reader;
GRANT SELECT (filename, applied_at) ON TABLE _selfhost.schema_migrations TO teamclu_mcp_reader;

DO $verify$
BEGIN
    IF EXISTS (
          SELECT 1 FROM pg_auth_members AS m
          WHERE m.member = 'teamclu_mcp_reader'::regrole AND m.set_option
      )
      OR has_schema_privilege('teamclu_mcp_reader', 'amux', 'USAGE')
      OR has_schema_privilege('teamclu_mcp_reader', '_selfhost', 'CREATE')
      OR has_table_privilege('teamclu_mcp_reader', '_selfhost.schema_migrations', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
      OR has_any_column_privilege('teamclu_mcp_reader', '_selfhost.schema_migrations', 'INSERT,UPDATE')
      OR NOT has_column_privilege('teamclu_mcp_reader', '_selfhost.schema_migrations', 'filename', 'SELECT')
      OR NOT has_column_privilege('teamclu_mcp_reader', '_selfhost.schema_migrations', 'applied_at', 'SELECT')
      OR EXISTS (
          SELECT 1 FROM pg_attribute AS a
          WHERE a.attrelid = '_selfhost.schema_migrations'::regclass
            AND a.attnum > 0 AND NOT a.attisdropped
            AND a.attname NOT IN ('filename', 'applied_at')
            AND has_column_privilege('teamclu_mcp_reader', a.attrelid, a.attnum, 'SELECT')
      )
    THEN
        RAISE EXCEPTION 'TeamClu MCP ledger privilege boundary does not match';
    END IF;
END
$verify$;
