-- Hangzhou Prod reviewed business projections aligned with the Dev ops-mcp manifest.
-- The pinned source catalog keeps future columns out until reviewed.
DO $prod_ops_mcp_business$
DECLARE
    source record;
    column_list text;
    omission_count integer;
    table_oid oid;
    view_oid oid;
    reader constant oid := to_regrole('teamclu_studio_reader');
    owner_role constant oid := to_regrole('teamclu_platform_admin');
    expected_catalog constant text := '08f4091d0ad2adb1e251d82418c8b6924c32e1617bc880b98f4179d5c56ec5e1';
    actual_catalog text;
BEGIN
    IF current_database() <> 'teamclu_platform'
       OR current_setting('application_name') <> 'teamclu-db-migrate-psql' THEN
        RETURN;
    END IF;
    IF session_user = 'teamclu_dev_migration_runner'
       AND current_user = 'teamclu_dev_migration_owner' THEN
        RETURN;
    END IF;
    IF session_user <> 'teamclu_platform_admin'
       OR current_user <> 'teamclu_platform_admin'
       OR pg_is_in_recovery()
       OR reader IS NULL
       OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE oid = owner_role AND rolbypassrls)
       OR EXISTS (
           SELECT 1 FROM pg_roles WHERE oid = reader
             AND (NOT rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
       )
       OR pg_has_role(reader, owner_role, 'SET')
       OR pg_has_role(reader, owner_role, 'USAGE') THEN
        RAISE EXCEPTION 'Prod platform or Studio role preflight failed';
    END IF;

    IF to_regnamespace('ops_mcp_business') IS NOT NULL THEN
        RAISE EXCEPTION 'Business projection schema already exists; reconcile before release';
    END IF;

    SELECT encode(sha256(convert_to(string_agg(
        concat_ws('|', ns.nspname, rel.relname, rel.relkind,
            a.attnum, a.attname, tn.nspname, ty.typname, a.atttypmod),
        E'\n' ORDER BY ns.nspname COLLATE "C", rel.relname COLLATE "C", a.attnum), 'UTF8')), 'hex')
    INTO actual_catalog
    FROM pg_class rel
    JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    JOIN pg_attribute a ON a.attrelid = rel.oid
    JOIN pg_type ty ON ty.oid = a.atttypid
    JOIN pg_namespace tn ON tn.oid = ty.typnamespace
    WHERE ns.nspname IN ('amux', 'public') AND rel.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND a.attnum > 0 AND NOT a.attisdropped;

    IF actual_catalog IS DISTINCT FROM expected_catalog THEN
        RAISE EXCEPTION 'Prod product column catalog differs from the reviewed snapshot';
    END IF;

    PERFORM set_config('lock_timeout', '5s', true);
    CREATE SCHEMA ops_mcp_business AUTHORIZATION teamclu_platform_admin;
    REVOKE ALL ON SCHEMA ops_mcp_business FROM PUBLIC, anon, authenticated, service_role;
    GRANT USAGE ON SCHEMA ops_mcp_business TO teamclu_studio_reader;

    FOR source IN
        SELECT * FROM (VALUES
            ('amux', 'actor_client_versions', '{}'::name[]),
            ('amux', 'actor_message_feedback', '{}'::name[]),
            ('amux', 'actor_session_report', '{}'::name[]),
            ('amux', 'actor_skill_usage', '{}'::name[]),
            ('amux', 'actors', '{}'::name[]),
            ('amux', 'agent_member_access', '{}'::name[]),
            ('amux', 'agents', '{}'::name[]),
            ('amux', 'ai_usage_logs', '{}'::name[]),
            ('amux', 'amuxc_access_log', '{}'::name[]),
            ('amux', 'amuxc_blobs', '{}'::name[]),
            ('amux', 'amuxc_file_versions', '{}'::name[]),
            ('amux', 'amuxc_files', '{}'::name[]),
            ('amux', 'amuxc_path_acl', '{}'::name[]),
            ('amux', 'amuxc_path_acl_grants', '{}'::name[]),
            ('amux', 'amuxc_path_acl_role_grants', '{}'::name[]),
            ('amux', 'amuxc_upload_sessions', '{}'::name[]),
            ('amux', 'app_actions', '{}'::name[]),
            ('amux', 'app_agent_sessions', '{}'::name[]),
            ('amux', 'app_cron_jobs', '{headers}'::name[]),
            ('amux', 'app_cron_runs', '{}'::name[]),
            ('amux', 'app_delegations', '{}'::name[]),
            ('amux', 'app_env_vars', '{value,ciphertext}'::name[]),
            ('amux', 'app_forge_repos', '{}'::name[]),
            ('amux', 'app_grants', '{}'::name[]),
            ('amux', 'app_lifecycle_operations', '{token}'::name[]),
            ('amux', 'app_links', '{}'::name[]),
            ('amux', 'app_member_access', '{}'::name[]),
            ('amux', 'apps', '{deploy_token,custom_domain_token}'::name[]),
            ('amux', 'client_presence', '{}'::name[]),
            ('amux', 'credit_ledger', '{}'::name[]),
            ('amux', 'credit_reservation', '{}'::name[]),
            ('amux', 'deployment_settings', '{}'::name[]),
            ('amux', 'device_push_tokens', '{token}'::name[]),
            ('amux', 'idea_activities', '{}'::name[]),
            ('amux', 'idea_likes', '{}'::name[]),
            ('amux', 'ideas', '{}'::name[]),
            ('amux', 'live_activity_tokens', '{token}'::name[]),
            ('amux', 'marketplace_skill_versions', '{}'::name[]),
            ('amux', 'marketplace_skills', '{}'::name[]),
            ('amux', 'member_credit_quota', '{}'::name[]),
            ('amux', 'members', '{}'::name[]),
            ('amux', 'messages', '{}'::name[]),
            ('amux', 'notification_prefs', '{}'::name[]),
            ('amux', 'org_roles_users', '{}'::name[]),
            ('amux', 'permissions', '{}'::name[]),
            ('amux', 'push_idempotency', '{}'::name[]),
            ('amux', 'session_mutes', '{}'::name[]),
            ('amux', 'session_participants', '{}'::name[]),
            ('amux', 'session_read_markers', '{}'::name[]),
            ('amux', 'sessions', '{}'::name[]),
            ('amux', 'shortcuts', '{}'::name[]),
            ('amux', 'sso_directory_apps', '{permanent_code}'::name[]),
            ('amux', 'sso_identities', '{}'::name[]),
            ('amux', 'sso_org_bindings', '{permanent_code}'::name[]),
            ('amux', 'support_agents', '{}'::name[]),
            ('amux', 'support_grants', '{}'::name[]),
            ('amux', 'support_identities', '{}'::name[]),
            ('amux', 'team_capability_pack_connectors', '{}'::name[]),
            ('amux', 'team_capability_pack_installs', '{}'::name[]),
            ('amux', 'team_capability_pack_skills', '{}'::name[]),
            ('amux', 'team_capability_packs', '{}'::name[]),
            ('amux', 'team_credit_balance', '{}'::name[]),
            ('amux', 'team_credit_settings', '{}'::name[]),
            ('amux', 'team_invites', '{token}'::name[]),
            ('amux', 'team_join_links', '{token}'::name[]),
            ('amux', 'team_mcp_installs', '{}'::name[]),
            ('amux', 'team_mcp_servers', '{args,url,headers,env}'::name[]),
            ('amux', 'team_members', '{}'::name[]),
            ('amux', 'team_skill_installs', '{}'::name[]),
            ('amux', 'team_skill_versions', '{}'::name[]),
            ('amux', 'team_skills', '{}'::name[]),
            ('amux', 'team_workspace_config', '{git_token}'::name[]),
            ('amux', 'teams', '{}'::name[]),
            ('amux', 'wiki_maintainer_checkpoints', '{}'::name[]),
            ('amux', 'wiki_maintainer_configs', '{}'::name[]),
            ('amux', 'wiki_maintainer_state', '{publish_token_hash}'::name[]),
            ('amux', 'wiki_maintainer_uploads', '{}'::name[]),
            ('amux', 'workspaces', '{}'::name[]),
            ('public', 'email_users_links', '{}'::name[]),
            ('public', 'orgs', '{}'::name[]),
            ('public', 'plans', '{}'::name[]),
            ('public', 'roles', '{}'::name[]),
            ('public', 'roles_users', '{}'::name[]),
            ('public', 'users', '{}'::name[])
        ) AS relations(schema_name, relation_name, excluded_columns)
    LOOP
        SELECT rel.oid INTO STRICT table_oid
        FROM pg_class rel
        JOIN pg_namespace ns ON ns.oid = rel.relnamespace
        WHERE ns.nspname = source.schema_name AND rel.relname = source.relation_name
          AND rel.relkind = 'r'
          AND has_schema_privilege(owner_role, ns.oid, 'USAGE')
          AND has_table_privilege(owner_role, rel.oid, 'SELECT');

        SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum)
                  FILTER (WHERE a.attname <> ALL (source.excluded_columns)),
               count(*) FILTER (WHERE a.attname = ANY (source.excluded_columns))
        INTO column_list, omission_count
        FROM pg_attribute a
        WHERE a.attrelid = table_oid AND a.attnum > 0 AND NOT a.attisdropped;

        IF column_list IS NULL OR omission_count <> cardinality(source.excluded_columns) THEN
            RAISE EXCEPTION 'Projection columns drifted for %.%', source.schema_name, source.relation_name;
        END IF;

        -- The inlineable CTE prevents automatic writes through a plain view.
        EXECUTE format(
            'CREATE VIEW ops_mcp_business.%I WITH (security_barrier = true) AS WITH source_rows AS NOT MATERIALIZED'
            ' (SELECT %s FROM ONLY %I.%I) SELECT %s FROM source_rows',
            source.relation_name, column_list, source.schema_name, source.relation_name, column_list
        );
        EXECUTE format(
            'REVOKE ALL ON ops_mcp_business.%I FROM PUBLIC, anon, authenticated, service_role',
            source.relation_name
        );
        EXECUTE format(
            'GRANT SELECT ON ops_mcp_business.%I TO teamclu_studio_reader',
            source.relation_name
        );

        view_oid := to_regclass(format('ops_mcp_business.%I', source.relation_name));
        IF pg_relation_is_updatable(view_oid, true) <> 0
           OR NOT has_table_privilege(reader, view_oid, 'SELECT')
           OR has_table_privilege(reader, view_oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
           OR EXISTS (
            SELECT 1 FROM pg_class v
            CROSS JOIN LATERAL aclexplode(v.relacl) AS access
            WHERE v.oid = view_oid
              AND access.grantee <> owner_role
              AND (access.grantee <> reader OR access.privilege_type <> 'SELECT' OR access.is_grantable)
        ) THEN
            RAISE EXCEPTION 'Unexpected view capabilities for %', source.relation_name;
        END IF;
    END LOOP;

    IF NOT has_schema_privilege(reader, 'ops_mcp_business', 'USAGE')
       OR has_schema_privilege(reader, 'ops_mcp_business', 'CREATE')
       OR EXISTS (
        SELECT 1 FROM pg_namespace n
        CROSS JOIN LATERAL aclexplode(n.nspacl) AS access
        WHERE n.nspname = 'ops_mcp_business' AND access.grantee <> owner_role
          AND (access.grantee <> reader OR access.privilege_type <> 'USAGE' OR access.is_grantable)
    ) THEN
        RAISE EXCEPTION 'Unexpected business schema grant';
    END IF;
END
$prod_ops_mcp_business$;
