-- Dev and Prod now use the same migration login name on separate databases.
-- The installed reconciliation function retains its environment-specific owner.
DO $fix_dev_business_reader$
DECLARE
    hook_oid oid;
    hook_owner oid;
    existing_acl aclitem[];
    existing_config text[];
    existing_definition text;
    updated_definition text;
    old_branch constant text := $old$ELSIF current_user = 'teamclu_platform_admin' AND session_user = current_user THEN
        reader := 'teamclu_prod_ops_mcp_reader';$old$;
    dev_branch constant text := $dev$ELSIF current_user = 'teamclu_platform_admin' AND session_user = current_user THEN
        reader := 'teamclu_dev_ops_mcp_reader';$dev$;
BEGIN
    IF current_database() <> 'teamclu_platform' THEN
        RETURN;
    END IF;
    hook_oid := to_regprocedure('ops_mcp_reader_admin.reconcile_business_reads()');
    IF hook_oid IS NULL THEN
        RETURN;
    END IF;

    SELECT proowner, proacl, proconfig, pg_get_functiondef(oid)
      INTO STRICT hook_owner, existing_acl, existing_config, existing_definition
      FROM pg_proc WHERE oid = hook_oid AND NOT prosecdef;

    IF hook_owner = to_regrole('teamclu_platform_admin') THEN
        RETURN;
    END IF;
    IF hook_owner IS DISTINCT FROM to_regrole('teamclu_dev_migration_owner')
       OR NOT pg_has_role(hook_owner, 'USAGE') THEN
        RAISE EXCEPTION 'Unexpected owner or actor for the Dev business reader reconciler';
    END IF;

    IF strpos(existing_definition, dev_branch) > 0 AND strpos(existing_definition, old_branch) = 0 THEN
        RETURN; -- This Dev installation already received the correction through DMS.
    END IF;
    updated_definition := replace(existing_definition, old_branch, dev_branch);
    IF strpos(existing_definition, dev_branch) > 0 OR updated_definition = existing_definition
       OR length(existing_definition) - length(replace(existing_definition, old_branch, '')) <> length(old_branch) THEN
        RAISE EXCEPTION 'Unexpected Dev business reader reconciler role mapping';
    END IF;

    EXECUTE updated_definition;

    IF NOT EXISTS (
        SELECT 1 FROM pg_proc WHERE oid = hook_oid AND proowner = hook_owner AND NOT prosecdef
          AND proacl IS NOT DISTINCT FROM existing_acl AND proconfig IS NOT DISTINCT FROM existing_config
          AND pg_get_functiondef(oid) = updated_definition
    ) THEN
        RAISE EXCEPTION 'Dev business reader reconciler definition or permissions did not reconcile';
    END IF;
END
$fix_dev_business_reader$;
