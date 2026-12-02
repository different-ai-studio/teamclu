-- Hangzhou platform only. Studio uses the existing dedicated reader.
-- USAGE on net also makes the schema's existing PUBLIC grants usable.
DO $studio_read_tool_access$
DECLARE
    reader oid;
    buckets regclass;
    ledger regclass;
    storage_owner oid;
    admin_grants_storage_usage boolean;
BEGIN
    IF current_database() <> 'teamclu_platform' THEN
        RETURN;
    END IF;

    IF session_user <> 'teamclu_platform_admin'
       OR current_user <> 'teamclu_platform_admin'
       OR pg_is_in_recovery() THEN
        RAISE EXCEPTION 'Studio grants require the platform administrator on the platform primary';
    END IF;

    reader := to_regrole('teamclu_studio_reader');
    ledger := to_regclass('_selfhost.schema_migrations');

    SELECT c.oid, c.relowner INTO buckets, storage_owner
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'storage' AND c.relname = 'buckets' AND c.relrowsecurity;

    IF reader IS NULL OR buckets IS NULL OR ledger IS NULL THEN
        RAISE EXCEPTION 'Required Studio reader, storage buckets with RLS or migration ledger is absent';
    END IF;

    IF storage_owner IS NULL
       OR storage_owner IS DISTINCT FROM to_regrole('supabase_storage_admin')::oid
       OR NOT pg_has_role(storage_owner, 'SET') THEN
        RAISE EXCEPTION 'Studio bucket policy requires RLS and SET privilege on the expected storage table owner';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_policy p
        CROSS JOIN LATERAL unnest(p.polroles) AS target(role_oid)
        WHERE p.polrelid = buckets AND p.polpermissive AND p.polcmd IN ('r', '*')
          AND CASE
              WHEN target.role_oid = 0 THEN true
              ELSE pg_has_role(reader, target.role_oid, 'USAGE')
          END
    ) THEN
        RAISE EXCEPTION 'Review existing storage bucket policies applicable to the Studio reader';
    END IF;

    IF NOT has_schema_privilege('net', 'USAGE WITH GRANT OPTION')
       OR NOT has_schema_privilege('_selfhost', 'USAGE WITH GRANT OPTION')
       OR NOT has_column_privilege(ledger, 'filename', 'SELECT WITH GRANT OPTION')
       OR NOT has_column_privilege(ledger, 'applied_at', 'SELECT WITH GRANT OPTION') THEN
        RAISE EXCEPTION 'Platform administrator lacks a required net or ledger grant option';
    END IF;

    admin_grants_storage_usage := has_schema_privilege('storage', 'USAGE WITH GRANT OPTION');
    IF NOT admin_grants_storage_usage
       AND NOT has_schema_privilege(storage_owner, 'storage', 'USAGE WITH GRANT OPTION') THEN
        RAISE EXCEPTION 'Neither approved role can grant storage schema usage';
    END IF;

    GRANT USAGE ON SCHEMA net, _selfhost TO teamclu_studio_reader;
    GRANT SELECT (filename, applied_at) ON _selfhost.schema_migrations TO teamclu_studio_reader;
    IF admin_grants_storage_usage THEN
        GRANT USAGE ON SCHEMA storage TO teamclu_studio_reader;
    END IF;

    SET LOCAL ROLE supabase_storage_admin;
    IF NOT admin_grants_storage_usage THEN
        GRANT USAGE ON SCHEMA storage TO teamclu_studio_reader;
    END IF;
    GRANT SELECT (id, name, public) ON storage.buckets TO teamclu_studio_reader;
    CREATE POLICY studio_reader_public_buckets
        ON storage.buckets FOR SELECT TO teamclu_studio_reader USING (public);
    SET LOCAL ROLE teamclu_platform_admin;
END
$studio_read_tool_access$;
