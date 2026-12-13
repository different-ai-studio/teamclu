-- Hangzhou Prod only: expose the existing SSO consumption timestamp without its flow payload.
DO $grant_prod_sso_consumed_at$
DECLARE
    hook oid;
    reader oid := to_regrole('teamclu_prod_ops_mcp_reader');
    dev_reader oid := to_regrole('teamclu_dev_ops_mcp_reader');
    before_hook pg_proc%ROWTYPE;
    table_oid oid;
    original_md5 constant text := 'b2cc93a47509c2acda4e0907ed70ca20';
    applied_md5 constant text := '7bcab2f67fd4b1e6e56ddf12fcbda0a6';
    block_start constant text := 'IF entry.selected AND (';
    gate constant text := $timestamp_only$IF entry.selected AND NOT (
            reader = 'teamclu_prod_ops_mcp_reader' AND entry.nspname = 'amux'
            AND entry.relname = 'sso_flows'
            AND entry.approved_columns IS NOT DISTINCT FROM ARRAY['consumed_at']::name[]
        ) AND ($timestamp_only$;
    body_after text;
BEGIN
    SET LOCAL search_path = pg_catalog;
    IF current_database() <> 'teamclu_platform'
       OR current_setting('application_name') <> 'teamclu-db-migrate-psql'
       OR (session_user = 'teamclu_dev_migration_runner' AND current_user = 'teamclu_dev_migration_owner') THEN
        RETURN;
    END IF;

    SELECT p.oid INTO hook FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'ops_mcp_reader_admin' AND p.proname = 'reconcile_business_reads' AND p.pronargs = 0;
    SELECT * INTO before_hook FROM pg_proc WHERE oid = hook;

    -- The current Dev ACK runner shares the production login name. Its installed hook has a different owner.
    IF session_user = 'teamclu_platform_admin' AND current_user = session_user
       AND dev_reader IS NOT NULL AND reader IS NULL
       AND before_hook.proowner = to_regrole('teamclu_dev_migration_owner') THEN
        RETURN;
    END IF;
    IF session_user <> 'teamclu_platform_admin' OR current_user <> session_user
       OR pg_is_in_recovery() OR reader IS NULL OR dev_reader IS NOT NULL
       OR hook IS NULL OR before_hook.proowner <> to_regrole('teamclu_platform_admin')
       OR before_hook.prosecdef OR before_hook.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']
       OR has_function_privilege(reader, hook, 'EXECUTE') THEN
        RAISE EXCEPTION 'Unexpected Prod timestamp migration target, reader or reconciler';
    END IF;

    SELECT c.oid INTO table_oid
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = 'amux' AND c.relname = 'sso_flows' AND c.relkind = 'r'
      AND c.relowner = to_regrole('teamclu_platform_admin') AND c.relrowsecurity
      AND a.attname = 'consumed_at' AND a.attnum > 0 AND NOT a.attisdropped
      AND a.atttypid = 'timestamptz'::regtype;
    IF table_oid IS NULL OR EXISTS (
        SELECT 1 FROM pg_policy p WHERE p.polrelid = table_oid
          AND p.polcmd IN ('r','*') AND NOT p.polpermissive AND p.polroles && ARRAY[0::oid,reader]
    ) THEN
        RAISE EXCEPTION 'Unexpected Prod sso_flows timestamp type, ownership or RLS';
    END IF;

    IF md5(before_hook.prosrc) = original_md5 THEN
        IF (length(before_hook.prosrc) - length(replace(before_hook.prosrc, block_start, ''))) <> length(block_start)
           OR EXISTS (
               SELECT 1 FROM ops_mcp_reader_admin.business_scope WHERE schema_name = 'amux' AND relation_name = 'sso_flows'
           )
           OR has_any_column_privilege(reader, table_oid, 'SELECT, INSERT, UPDATE, REFERENCES')
           OR has_table_privilege(reader, table_oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
           OR EXISTS (
               SELECT 1 FROM pg_policy p WHERE p.polrelid = table_oid AND p.polname = 'ops_mcp_business_reader_select'
           ) THEN
            RAISE EXCEPTION 'Unexpected pre-existing Prod sso_flows reader authorization';
        END IF;

        body_after := replace(before_hook.prosrc, block_start, gate);
        IF md5(body_after) <> applied_md5 THEN
            RAISE EXCEPTION 'Unexpected timestamp-only reconciler definition';
        END IF;
        EXECUTE replace(pg_get_functiondef(hook), block_start, gate);
        IF NOT EXISTS (
            SELECT 1 FROM pg_proc p WHERE oid = hook AND p.prosrc = body_after
              AND to_jsonb(p) - 'prosrc' = to_jsonb(before_hook) - 'prosrc'
        ) THEN
            RAISE EXCEPTION 'Prod reconciler metadata or OID changed';
        END IF;

        INSERT INTO ops_mcp_reader_admin.business_scope (schema_name, relation_name, approved_columns)
        VALUES ('amux','sso_flows',ARRAY['consumed_at']::name[]);
        PERFORM ops_mcp_reader_admin.reconcile_business_reads();
    ELSIF md5(before_hook.prosrc) <> applied_md5 THEN
        RAISE EXCEPTION 'Prod reconciler source does not match the reviewed definition';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM ops_mcp_reader_admin.business_scope
        WHERE schema_name = 'amux' AND relation_name = 'sso_flows'
          AND approved_columns IS NOT DISTINCT FROM ARRAY['consumed_at']::name[]
    )
       OR has_table_privilege(reader, table_oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
       OR NOT has_column_privilege(reader, table_oid, 'consumed_at', 'SELECT')
       OR has_any_column_privilege(reader, table_oid, 'INSERT, UPDATE, REFERENCES, SELECT WITH GRANT OPTION')
       OR EXISTS (
           SELECT 1 FROM pg_attribute a WHERE a.attrelid = table_oid AND a.attnum > 0 AND NOT a.attisdropped
             AND a.attname <> 'consumed_at' AND has_column_privilege(reader, table_oid, a.attnum, 'SELECT')
       ) OR NOT EXISTS (
           SELECT 1 FROM pg_policy p WHERE p.polrelid = table_oid AND p.polname = 'ops_mcp_business_reader_select'
             AND p.polcmd = 'r' AND p.polpermissive AND p.polroles = ARRAY[reader]
             AND pg_get_expr(p.polqual,p.polrelid) = 'true' AND p.polwithcheck IS NULL
       ) THEN
        RAISE EXCEPTION 'Prod reader does not have exact timestamp-only privileges';
    END IF;
END
$grant_prod_sso_consumed_at$;
