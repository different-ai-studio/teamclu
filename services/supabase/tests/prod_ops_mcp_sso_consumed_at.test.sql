BEGIN;

CREATE TEMP TABLE ops_sso_timestamp_target AS
SELECT c.oid AS relation, r.oid AS reader
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_roles r ON r.rolname = 'teamclu_prod_ops_mcp_reader'
WHERE n.nspname = 'amux' AND c.relname = 'sso_flows';

SELECT plan(4);
SELECT * FROM skip('Requires the Hangzhou Prod SSO diagnostics fixture', 4)
WHERE NOT EXISTS (SELECT FROM ops_sso_timestamp_target);

SELECT ok(has_column_privilege(reader, relation, 'consumed_at', 'SELECT'),
    'the production reader can select the consumption timestamp')
FROM ops_sso_timestamp_target;

SELECT ok(NOT has_table_privilege(reader, relation,
    'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN'),
    'table-wide and write privileges are absent')
FROM ops_sso_timestamp_target;

SELECT ok(NOT EXISTS (
    SELECT FROM pg_attribute a WHERE a.attrelid = relation AND a.attnum > 0 AND NOT a.attisdropped
      AND a.attname <> 'consumed_at' AND has_column_privilege(reader, relation, a.attnum, 'SELECT')
), 'every other column, including credential material, is unreadable')
FROM ops_sso_timestamp_target;

SELECT ok(EXISTS (
    SELECT FROM pg_policy p WHERE p.polrelid = relation AND p.polname = 'ops_mcp_business_reader_select'
      AND p.polroles = ARRAY[reader] AND p.polcmd = 'r' AND p.polpermissive
      AND pg_get_expr(p.polqual, p.polrelid) = 'true'
), 'a SELECT policy scopes the existing production reader to its granted column')
FROM ops_sso_timestamp_target;

SELECT * FROM finish();
ROLLBACK;
