BEGIN;

CREATE TEMP TABLE mcp_reader_target AS
SELECT CASE pg_get_userbyid(nspowner)
    WHEN 'teamclu_dev_migration_owner' THEN to_regrole('teamclu_dev_ops_mcp_reader')::oid
    WHEN 'teamclu_platform_admin' THEN to_regrole('teamclu_prod_ops_mcp_reader')::oid
END AS reader
FROM pg_namespace WHERE nspname = 'ops_mcp_reader_admin';

SELECT plan(5);
SELECT * FROM skip('Requires the Hangzhou direct-reader fixture', 5)
WHERE NOT EXISTS (SELECT FROM mcp_reader_target);

SELECT ok(reader IS NOT NULL AND has_schema_privilege(reader, 'amux', 'USAGE')
    AND NOT has_schema_privilege(reader, 'ops_mcp_reader_admin', 'USAGE'),
    'reader can reach the source schema and cannot reach access administration')
FROM mcp_reader_target;

SELECT ok(has_table_privilege(reader, 'amux.teams', 'SELECT')
    AND NOT has_table_privilege(reader, 'amux.teams', 'INSERT, UPDATE, DELETE, TRUNCATE, MAINTAIN'),
    'ordinary business table is readable, including future columns, and table writes are denied')
FROM mcp_reader_target;

SELECT ok(has_column_privilege(reader, 'amux.apps', 'name', 'SELECT')
    AND NOT has_column_privilege(reader, 'amux.apps', 'deploy_token', 'SELECT')
    AND NOT has_any_column_privilege(reader, 'amux.app_secrets', 'SELECT'),
    'mixed table business columns are readable and credential columns and tables are excluded')
FROM mcp_reader_target;

SELECT ok(NOT EXISTS (
    SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND has_schema_privilege(reader, n.oid, 'USAGE') AND has_function_privilege(reader, p.oid, 'EXECUTE')
), 'reader cannot call non-system routines')
FROM mcp_reader_target;

SELECT ok(EXISTS (
    SELECT FROM pg_policy p WHERE p.polrelid = to_regclass('amux.app_actions')
      AND p.polname = 'ops_mcp_business_reader_select' AND p.polroles = ARRAY[reader]
      AND p.polpermissive AND p.polcmd = 'r' AND pg_get_expr(p.polqual, p.polrelid) = 'true'
), 'cross-tenant reads on an RLS table use a policy scoped to the reader')
FROM mcp_reader_target;

SELECT * FROM finish();
ROLLBACK;
