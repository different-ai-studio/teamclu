-- Separate change. Release only after Dev and Prod have passed direct MCP acceptance.
DO $retire_legacy_business_views$
DECLARE
    runtime_reader name;
    legacy_owner name;
    invoker name := current_user;
    expected_fingerprint text;
    actual_fingerprint text;
    legacy_oid oid;
    view_count integer;
    item record;
BEGIN
    SET LOCAL search_path = pg_catalog;
    SET LOCAL lock_timeout = '5s';
    IF current_database() <> 'teamclu_platform'
       OR current_setting('application_name') <> 'teamclu-db-migrate-psql' THEN
        RETURN;
    END IF;
    IF session_user = 'teamclu_dev_migration_runner' AND current_user = 'teamclu_dev_migration_owner' THEN
        runtime_reader := 'teamclu_dev_ops_mcp_reader';
        legacy_owner := invoker;
        expected_fingerprint := '2de7819eded03629974e6741e1289271';
    ELSIF session_user = 'teamclu_platform_admin' AND current_user = session_user THEN
        runtime_reader := 'teamclu_prod_ops_mcp_reader';
        legacy_owner := invoker;
        expected_fingerprint := '6101a1bae08256f738944f43392f00b6';
    ELSE
        RAISE EXCEPTION 'Unexpected platform migration Job identity';
    END IF;

    legacy_oid := to_regnamespace('ops_mcp_business');
    IF pg_is_in_recovery() OR legacy_oid IS NULL
       OR to_regrole(runtime_reader) IS NULL
       OR to_regprocedure('ops_mcp_reader_admin.reconcile_business_reads()') IS NULL
       OR NOT pg_has_role(to_regrole(legacy_owner),'SET')
       OR NOT EXISTS (SELECT 1 FROM pg_namespace n WHERE n.oid=legacy_oid
                          AND n.nspowner=to_regrole(legacy_owner))
    THEN
        RAISE EXCEPTION 'Unexpected primary, direct-reader, or legacy schema state';
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND has_schema_privilege(runtime_reader,n.oid,'USAGE')
          AND has_function_privilege(runtime_reader,p.oid,'EXECUTE')
    ) THEN
        RAISE EXCEPTION 'Direct reader can execute a non-system routine';
    END IF;

    SELECT count(*), md5(string_agg(c.relname||chr(10)||pg_get_viewdef(c.oid,false),chr(10)
                                    ORDER BY c.relname COLLATE "C"))
    INTO view_count,actual_fingerprint
    FROM pg_class c
    WHERE c.relnamespace=legacy_oid AND c.relkind='v' AND c.relowner=to_regrole(legacy_owner);

    IF view_count<>84 OR actual_fingerprint IS DISTINCT FROM expected_fingerprint
       OR (SELECT count(*) FROM pg_class c WHERE c.relnamespace=legacy_oid)<>view_count THEN
        RAISE EXCEPTION 'Legacy view schema differs from the reviewed definition set';
    END IF;
    EXECUTE format('SET LOCAL ROLE %I',legacy_owner);
    IF EXISTS (
        SELECT 1 FROM pg_class v WHERE v.relnamespace=legacy_oid AND NOT EXISTS (
            SELECT 1 FROM ops_mcp_reader_admin.business_scope m
            JOIN pg_namespace n ON n.nspname=m.schema_name
            JOIN pg_class src ON src.relnamespace=n.oid AND src.relname=m.relation_name
            WHERE m.relation_name=v.relname AND src.relkind IN ('r','p')
              AND has_schema_privilege(runtime_reader,n.oid,'USAGE')
              AND CASE WHEN m.approved_columns IS NULL THEN has_table_privilege(runtime_reader,src.oid,'SELECT')
                  ELSE NOT EXISTS (
                    SELECT 1 FROM unnest(m.approved_columns) a(column_name)
                    WHERE NOT has_column_privilege(runtime_reader,src.oid,a.column_name,'SELECT')
                  )
              END
              AND (NOT src.relrowsecurity OR EXISTS (
                   SELECT 1 FROM pg_policy p WHERE p.polrelid=src.oid
                     AND p.polname='ops_mcp_business_reader_select' AND p.polcmd='r' AND p.polpermissive
                     AND p.polroles=ARRAY[to_regrole(runtime_reader)::oid]
                     AND pg_get_expr(p.polqual,p.polrelid)='true'
              ))
        )
    ) THEN
        RAISE EXCEPTION 'Direct reader does not cover every legacy view source';
    END IF;
    FOR item IN SELECT relname FROM pg_class WHERE relnamespace=legacy_oid ORDER BY relname LOOP
        EXECUTE format('DROP VIEW ops_mcp_business.%I RESTRICT',item.relname);
    END LOOP;
    DROP SCHEMA ops_mcp_business RESTRICT;
    EXECUTE format('SET LOCAL ROLE %I',invoker);
END
$retire_legacy_business_views$;
