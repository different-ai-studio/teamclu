-- Preprovision the environment's bare Normal RDS login through the approved credential workflow.
-- This exact file bootstraps Dev only via DMS and Prod only via the reviewed ACK Job.
-- Ordinary Dev migrations skip bootstrap; the installed helper runs in the runner before ledger commit.
DO $bootstrap$
DECLARE
    reader name;
    guard_role name;
    definition_owner name;
    expected_catalog text;
    expected_routine_count integer;
    expected_routine_owners name[];
    rpc record;
    existing_caller record;
    callable_before oid[];
    catalog text;
BEGIN
    SET LOCAL search_path = pg_catalog;
    IF current_database() <> 'teamclu_platform' THEN
        RETURN;
    END IF;
    IF session_user = 'teamclu_dev_dms_admin' AND current_user = session_user THEN
        reader := 'teamclu_dev_ops_mcp_reader';
        guard_role := 'teamclu_dev_dms_admin';
        definition_owner := 'teamclu_dev_migration_owner';
        expected_catalog := '50f5554df612503d1e776c4c8d7db867bb40b1dd6fd44338ea2fe7d9df257be3';
        expected_routine_count := 64;
        expected_routine_owners := ARRAY['teamclu_dev_migration_owner','teamclu_dev_platform_function_owner'];
    ELSIF current_setting('application_name') = 'teamclu-db-migrate-psql' THEN
        IF session_user = 'teamclu_dev_migration_runner' AND current_user = 'teamclu_dev_migration_owner' THEN
            RETURN;
        END IF;
        IF session_user <> 'teamclu_platform_admin' OR current_user <> session_user THEN
            RAISE EXCEPTION 'Unexpected platform migration Job identity';
        END IF;
        reader := 'teamclu_prod_ops_mcp_reader';
        guard_role := 'teamclu_platform_admin';
        definition_owner := guard_role;
        expected_catalog := '08f4091d0ad2adb1e251d82418c8b6924c32e1617bc880b98f4179d5c56ec5e1';
        expected_routine_count := 48;
        expected_routine_owners := ARRAY['teamclu_platform_admin'];
    ELSE
        RETURN;
    END IF;
    IF current_database() <> 'teamclu_platform'
       OR current_user <> guard_role OR session_user <> guard_role OR pg_is_in_recovery()
       OR NOT EXISTS (
           SELECT 1 FROM pg_roles r WHERE r.rolname=reader AND r.rolcanlogin
             AND NOT (r.rolsuper OR r.rolreplication OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls)
             AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE r.oid IN (m.roleid,m.member))
             AND NOT EXISTS (
                SELECT 1 FROM pg_shdepend d WHERE d.refclassid='pg_authid'::regclass AND d.refobjid=r.oid
             )
       ) OR to_regnamespace('ops_mcp_reader_admin') IS NOT NULL THEN
        RAISE EXCEPTION 'Unexpected platform database state, migration login or direct reader';
    END IF;
    SELECT encode(sha256(convert_to(string_agg(
         concat_ws('|', ns.nspname, rel.relname, rel.relkind,
           a.attnum, a.attname, tn.nspname, ty.typname, a.atttypmod),
         E'\n' ORDER BY ns.nspname COLLATE "C", rel.relname COLLATE "C", a.attnum), 'UTF8')), 'hex')
    INTO catalog
    FROM pg_class rel JOIN pg_namespace ns ON ns.oid=rel.relnamespace
    JOIN pg_attribute a ON a.attrelid=rel.oid
    JOIN pg_type ty ON ty.oid=a.atttypid JOIN pg_namespace tn ON ty.typnamespace=tn.oid
    WHERE ns.nspname IN ('amux','public') AND rel.relkind IN ('r','p','v','m','f')
      AND a.attnum>0 AND NOT a.attisdropped;
    IF catalog IS DISTINCT FROM expected_catalog THEN
        RAISE EXCEPTION 'Platform column catalog does not match the reviewed bootstrap input';
    END IF;
    IF (
        SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname IN ('amux','public') AND EXISTS (
            SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
            WHERE a.grantee=0 AND a.privilege_type='EXECUTE'
        )
    ) <> expected_routine_count THEN
        RAISE EXCEPTION 'PUBLIC routine inventory has drifted';
    END IF;

    FOR rpc IN
        SELECT p.oid,p.proowner,p.pronamespace,pg_get_userbyid(p.proowner) owner_name
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname IN ('amux','public') AND EXISTS (
            SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
            WHERE a.grantee=0 AND a.privilege_type='EXECUTE'
        )
        ORDER BY p.oid
    LOOP
        IF rpc.owner_name <> ALL(expected_routine_owners)
           OR NOT pg_has_role(rpc.proowner,'SET') THEN
            RAISE EXCEPTION 'Unexpected routine owner or migration membership';
        END IF;
        SELECT coalesce(array_agg(r.oid),'{}'::oid[]) INTO callable_before
        FROM pg_roles r
        WHERE r.rolname<>reader AND has_schema_privilege(r.oid,rpc.pronamespace,'USAGE')
          AND has_function_privilege(r.oid,rpc.oid,'EXECUTE');
        EXECUTE format('SET LOCAL ROLE %I',rpc.owner_name);
        EXECUTE format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC',rpc.oid::regprocedure);
        FOR existing_caller IN SELECT oid,rolname FROM pg_roles WHERE oid=ANY(callable_before) LOOP
            IF NOT has_function_privilege(existing_caller.oid,rpc.oid,'EXECUTE') THEN
                EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO %I',rpc.oid::regprocedure,existing_caller.rolname);
            END IF;
        END LOOP;
        EXECUTE format('SET LOCAL ROLE %I',guard_role);
        IF EXISTS (
            SELECT 1 FROM pg_roles r WHERE r.rolname<>reader AND (r.oid=ANY(callable_before)) IS DISTINCT FROM
              (has_schema_privilege(r.oid,rpc.pronamespace,'USAGE') AND has_function_privilege(r.oid,rpc.oid,'EXECUTE'))
        ) THEN
            RAISE EXCEPTION 'Legacy caller routine access changed for %',rpc.oid::regprocedure;
        END IF;
    END LOOP;

    EXECUTE format('CREATE SCHEMA ops_mcp_reader_admin AUTHORIZATION %I',definition_owner);
    EXECUTE format('SET LOCAL ROLE %I',definition_owner);
    REVOKE ALL ON SCHEMA ops_mcp_reader_admin FROM PUBLIC, anon, authenticated, service_role;
    CREATE TABLE ops_mcp_reader_admin.business_scope (
        schema_name name NOT NULL CHECK (schema_name IN ('amux','public')),
        relation_name name NOT NULL,
        approved_columns name[] CHECK (approved_columns IS NULL OR cardinality(approved_columns)>0),
        PRIMARY KEY(schema_name,relation_name)
    );
    COMMENT ON COLUMN ops_mcp_reader_admin.business_scope.approved_columns IS
        'NULL permits whole business tables. A nonempty array permits only named raw columns.';
    REVOKE ALL ON TABLE ops_mcp_reader_admin.business_scope FROM PUBLIC, anon, authenticated, service_role;
    INSERT INTO ops_mcp_reader_admin.business_scope VALUES
        ('amux','actor_client_versions',NULL),
        ('amux','actor_message_feedback',NULL),
        ('amux','actor_session_report',NULL),
        ('amux','actor_skill_usage',NULL),
        ('amux','actors',NULL),
        ('amux','agent_member_access',NULL),
        ('amux','agents',NULL),
        ('amux','ai_usage_logs',NULL),
        ('amux','amuxc_access_log',NULL),
        ('amux','amuxc_blobs',NULL),
        ('amux','amuxc_file_versions',NULL),
        ('amux','amuxc_files',NULL),
        ('amux','amuxc_path_acl',NULL),
        ('amux','amuxc_path_acl_grants',NULL),
        ('amux','amuxc_path_acl_role_grants',NULL),
        ('amux','amuxc_upload_sessions',NULL),
        ('amux','app_actions',NULL),
        ('amux','app_agent_sessions',NULL),
        ('amux','app_cron_jobs',ARRAY['id','app_id','name','enabled','schedule_expr','timezone','method','path','body','timeout_ms','last_run_at','next_run_at','created_by_member_id','created_at','updated_at','created_by_user_id']::name[]),
        ('amux','app_cron_runs',NULL),
        ('amux','app_delegations',NULL),
        ('amux','app_env_vars',ARRAY['app_id','key','is_secret','updated_by_member_id','created_at','updated_at','updated_by_user_id']::name[]),
        ('amux','app_forge_repos',NULL),
        ('amux','app_grants',NULL),
        ('amux','app_lifecycle_operations',ARRAY['id','app_id','kind','status','snapshot','steps','error','lease_owner','lease_until','in_flight','started_at','updated_at']::name[]),
        ('amux','app_links',NULL),
        ('amux','app_member_access',NULL),
        ('amux','apps',ARRAY['id','team_id','created_by_actor_id','name','slug','type','visibility','workspace_id','git_remote_url','git_auth_kind','provision_status','provision_error','fc_function_name','fc_region','fc_endpoint','fc_status','created_at','updated_at','git_commit_sha','runtime','auth_mode','oauth_client_id','oauth_app_id','deploy_started_at','deployed_auth_mode','org_id','auth_audience','auth_scope','auth_rules','custom_domain','custom_domain_verified_at','oss_bucket','storage_bytes','storage_counted_at','storage_quota_bytes','env_updated_at','env_deployed_at','deployed_type','start_spec','undeploy_operation','app_code','uses_app_code_domain','deploy_use_app_code_domain','function_naming_mode','artifact_verification','deploy_attempt_id','created_by_user_id','deployed_revision','infra_profile']::name[]),
        ('amux','client_presence',NULL),
        ('amux','credit_ledger',NULL),
        ('amux','credit_reservation',NULL),
        ('amux','deployment_settings',NULL),
        ('amux','device_push_tokens',ARRAY['id','user_id','device_id','platform','provider','app_version','created_at','last_seen_at','revoked_at','apns_topic','apns_environment']::name[]),
        ('amux','idea_activities',NULL),
        ('amux','idea_likes',NULL),
        ('amux','ideas',NULL),
        ('amux','live_activity_tokens',ARRAY['session_id','user_id','device_id','created_at','updated_at','agent_actor_id']::name[]),
        ('amux','marketplace_skill_versions',NULL),
        ('amux','marketplace_skills',NULL),
        ('amux','member_credit_quota',NULL),
        ('amux','members',NULL),
        ('amux','messages',NULL),
        ('amux','notification_prefs',NULL),
        ('amux','org_roles_users',NULL),
        ('amux','permissions',NULL),
        ('amux','push_idempotency',NULL),
        ('amux','session_mutes',NULL),
        ('amux','session_participants',NULL),
        ('amux','session_read_markers',NULL),
        ('amux','sessions',NULL),
        ('amux','shortcuts',NULL),
        ('amux','sso_directory_apps',ARRAY['provider','tenant_id','names_granted','last_checked_at','last_error','authorized_by','created_at','updated_at','auth_corp_id']::name[]),
        ('amux','sso_identities',NULL),
        ('amux','sso_org_bindings',ARRAY['provider','tenant_id','org_id','tenant_name','bound_by','created_at','updated_at']::name[]),
        ('amux','support_agents',NULL),
        ('amux','support_grants',NULL),
        ('amux','support_identities',NULL),
        ('amux','team_capability_pack_connectors',NULL),
        ('amux','team_capability_pack_installs',NULL),
        ('amux','team_capability_pack_skills',NULL),
        ('amux','team_capability_packs',NULL),
        ('amux','team_credit_balance',NULL),
        ('amux','team_credit_settings',NULL),
        ('amux','team_invites',ARRAY['id','team_id','kind','team_role','agent_kind','display_name','invited_by_actor_id','expires_at','consumed_at','consumed_by_actor_id','created_at','updated_at','target_actor_id','invite_email','invite_phone','status','declined_at']::name[]),
        ('amux','team_join_links',ARRAY['id','team_id','created_by_actor_id','expires_at','revoked_at','max_uses','use_count','created_at','updated_at']::name[]),
        ('amux','team_mcp_installs',NULL),
        ('amux','team_mcp_servers',ARRAY['id','team_id','name','transport','command','description','created_by','updated_by','created_at','updated_at']::name[]),
        ('amux','team_members',NULL),
        ('amux','team_skill_installs',NULL),
        ('amux','team_skill_versions',NULL),
        ('amux','team_skills',NULL),
        ('amux','team_workspace_config',ARRAY['team_id','git_url','git_branch','ai_gateway_endpoint','enabled','created_at','updated_at','sync_mode','oss_change_seq','litellm_team_id','llm_enabled','llm_base_url','llm_models']::name[]),
        ('amux','teams',NULL),
        ('amux','wiki_maintainer_checkpoints',NULL),
        ('amux','wiki_maintainer_configs',NULL),
        ('amux','wiki_maintainer_state',ARRAY['team_id','config_version','generation','current_checkpoint_id','stage','publishing','published_generation','published_commit','sync_status','updated_at']::name[]),
        ('amux','wiki_maintainer_uploads',NULL),
        ('amux','workspaces',NULL),
        ('public','email_users_links',NULL),
        ('public','orgs',NULL),
        ('public','plans',NULL),
        ('public','roles',NULL),
        ('public','roles_users',NULL),
        ('public','users',NULL);
    EXECUTE $definition$
CREATE FUNCTION ops_mcp_reader_admin.reconcile_business_reads()
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $reconcile$
DECLARE
    reader name;
    entry record;
    approved_sql text;
    stale_sql text;
    missing_sql text;
    existing_policy oid;
    rpc record;
    existing_caller record;
    callable_before oid[];
BEGIN
    IF current_user = 'teamclu_dev_migration_owner'
       AND session_user IN ('teamclu_dev_dms_admin','teamclu_dev_migration_runner') THEN
        reader := 'teamclu_dev_ops_mcp_reader';
    ELSIF current_user = 'teamclu_platform_admin' AND session_user = current_user THEN
        reader := 'teamclu_prod_ops_mcp_reader';
    ELSE
        RAISE EXCEPTION 'Unexpected business scope reconciler identity';
    END IF;
    IF current_database() <> 'teamclu_platform' OR pg_is_in_recovery()
       OR NOT EXISTS (
          SELECT 1 FROM pg_roles r WHERE r.rolname = reader AND r.rolcanlogin
            AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
            AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE r.oid IN (m.roleid,m.member))
       ) THEN
        RAISE EXCEPTION 'Unexpected business reader, migration identity or database';
    END IF;
    IF NOT has_schema_privilege(reader,'amux','USAGE') OR NOT has_schema_privilege(reader,'public','USAGE') THEN
        RAISE EXCEPTION 'Business reader lacks schema access for direct queries';
    END IF;
    IF has_database_privilege(reader, current_database(), 'CREATE')
       OR has_schema_privilege(reader, 'ops_mcp_reader_admin', 'USAGE') THEN
        RAISE EXCEPTION 'Business reader must not control the database or migration metadata';
    END IF;
    FOR rpc IN
        SELECT p.oid,p.proowner,p.pronamespace
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname IN ('amux','public') AND EXISTS (
            SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
            WHERE a.grantee=0 AND a.privilege_type='EXECUTE'
        )
        ORDER BY p.oid
    LOOP
        IF NOT pg_has_role(rpc.proowner,'USAGE') THEN
            RAISE EXCEPTION 'Unexpected PUBLIC routine owner: %',rpc.oid::regprocedure;
        END IF;
        SELECT coalesce(array_agg(r.oid), '{}'::oid[]) INTO callable_before
        FROM pg_roles r
        WHERE r.rolname <> reader AND has_schema_privilege(r.oid,rpc.pronamespace,'USAGE')
          AND has_function_privilege(r.oid,rpc.oid,'EXECUTE');
        EXECUTE format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC',rpc.oid::regprocedure);
        FOR existing_caller IN SELECT oid,rolname FROM pg_roles WHERE oid=ANY(callable_before) LOOP
            IF NOT has_function_privilege(existing_caller.oid,rpc.oid,'EXECUTE') THEN
                EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO %I',rpc.oid::regprocedure,existing_caller.rolname);
            END IF;
        END LOOP;
        IF EXISTS (
            SELECT 1 FROM pg_roles r WHERE r.rolname<>reader AND (r.oid=ANY(callable_before)) IS DISTINCT FROM
              (has_schema_privilege(r.oid,rpc.pronamespace,'USAGE') AND has_function_privilege(r.oid,rpc.oid,'EXECUTE'))
        ) THEN
            RAISE EXCEPTION 'Current caller EXECUTE parity failed for %',rpc.oid::regprocedure;
        END IF;
    END LOOP;

    IF EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND has_schema_privilege(reader,n.oid,'USAGE') AND has_function_privilege(reader,p.oid,'EXECUTE')
    ) THEN
        RAISE EXCEPTION 'Business reader can still execute a non-system routine';
    END IF;
    IF EXISTS (
        SELECT 1 FROM ops_mcp_reader_admin.business_scope m
        WHERE NOT EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname=m.schema_name AND c.relname=m.relation_name AND c.relkind IN ('r','p')
        )
    ) THEN
        RAISE EXCEPTION 'Business relation metadata is stale; update it in the source DDL migration';
    END IF;

    FOR entry IN
        SELECT n.nspname,c.relname,c.oid,c.relowner,c.relrowsecurity,
               m.approved_columns,
               m.relation_name IS NOT NULL OR
                  coalesce(obj_description(c.oid,'pg_class') ~ '(^|\n)ops-mcp-reader: business($|\n)',false) AS selected
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        LEFT JOIN ops_mcp_reader_admin.business_scope m
          ON m.schema_name=n.nspname AND m.relation_name=c.relname
        WHERE n.nspname IN ('amux','public') AND c.relkind IN ('r','p')
        ORDER BY n.nspname,c.relname
    LOOP
        IF entry.selected AND (
            (entry.nspname='amux' AND entry.relname IN (
                'app_secrets','device_logins','sso_flows','sso_suite_tickets','team_env_secrets',
                'wecom_app_login_flows','wecom_app_login_spent_codes'
            )) OR EXISTS (
                SELECT 1 FROM (VALUES
                    ('app_cron_jobs','headers'), ('app_env_vars','value'), ('app_env_vars','ciphertext'),
                    ('app_lifecycle_operations','token'), ('apps','deploy_token'), ('apps','custom_domain_token'),
                    ('device_push_tokens','token'), ('live_activity_tokens','token'),
                    ('sso_directory_apps','permanent_code'), ('sso_org_bindings','permanent_code'),
                    ('team_invites','token'), ('team_join_links','token'), ('team_mcp_servers','args'),
                    ('team_mcp_servers','url'), ('team_mcp_servers','headers'), ('team_mcp_servers','env'),
                    ('team_workspace_config','git_token'), ('wiki_maintainer_state','publish_token_hash')
                ) denied(rel,col)
                WHERE entry.nspname='amux' AND entry.relname=denied.rel
                  AND (entry.approved_columns IS NULL OR denied.col=ANY(entry.approved_columns))
            )
        ) THEN
            RAISE EXCEPTION 'Business scope includes a credential-bearing relation or column: %.%',entry.nspname,entry.relname;
        END IF;
        SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum)
                  FILTER (WHERE a.attname=ANY(entry.approved_columns)),
               string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum)
                  FILTER (WHERE (NOT entry.selected OR
                                 (entry.approved_columns IS NOT NULL AND a.attname<>ALL(entry.approved_columns)))
                         AND EXISTS (
                            SELECT 1 FROM aclexplode(a.attacl) priv
                            WHERE priv.grantee=to_regrole(reader)::oid AND priv.privilege_type='SELECT'
                         )),
               string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum)
                  FILTER (WHERE a.attname=ANY(entry.approved_columns) AND NOT
                     has_column_privilege(reader,entry.oid,a.attnum,'SELECT'))
        INTO approved_sql, stale_sql, missing_sql
        FROM pg_attribute a WHERE a.attrelid=entry.oid AND a.attnum>0 AND NOT a.attisdropped;

        SELECT p.oid INTO existing_policy FROM pg_policy p
        WHERE p.polrelid=entry.oid AND p.polname='ops_mcp_business_reader_select';
        IF existing_policy IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM pg_policy p WHERE p.oid=existing_policy
              AND p.polpermissive AND p.polcmd='r' AND p.polroles=ARRAY[to_regrole(reader)::oid]
              AND pg_get_expr(p.polqual,p.polrelid)='true' AND p.polwithcheck IS NULL
        ) THEN
            RAISE EXCEPTION 'Unexpected managed policy on %.%',entry.nspname,entry.relname;
        END IF;

        IF (entry.selected OR stale_sql IS NOT NULL OR existing_policy IS NOT NULL
            OR has_table_privilege(reader,entry.oid,'SELECT')) AND
           NOT pg_has_role(entry.relowner,'USAGE') THEN
            RAISE EXCEPTION 'Migration role lacks table owner privileges for %.%',entry.nspname,entry.relname;
        END IF;

        IF (NOT entry.selected OR entry.approved_columns IS NOT NULL) AND
            has_table_privilege(reader,entry.oid,'SELECT') THEN
            EXECUTE format('REVOKE SELECT ON TABLE %I.%I FROM %I',entry.nspname,entry.relname,reader);
            missing_sql := approved_sql;
        END IF;
        IF stale_sql IS NOT NULL THEN
            EXECUTE format('REVOKE SELECT (%s) ON TABLE %I.%I FROM %I',stale_sql,entry.nspname,entry.relname,reader);
        END IF;
        IF NOT entry.selected THEN
            IF existing_policy IS NOT NULL THEN
                EXECUTE format('DROP POLICY ops_mcp_business_reader_select ON %I.%I',entry.nspname,entry.relname);
            END IF;
            IF has_any_column_privilege(reader,entry.oid,'SELECT') THEN
                RAISE EXCEPTION 'Unclassified table remains readable: %.%',entry.nspname,entry.relname;
            END IF;
            CONTINUE;
        END IF;
        IF entry.approved_columns IS NULL THEN
            IF NOT has_table_privilege(reader,entry.oid,'SELECT') THEN
                EXECUTE format('GRANT SELECT ON TABLE %I.%I TO %I',entry.nspname,entry.relname,reader);
            END IF;
        ELSE
            IF approved_sql IS NULL OR cardinality(entry.approved_columns)<>(
                SELECT count(*) FROM pg_attribute a WHERE a.attrelid=entry.oid
                  AND a.attnum>0 AND NOT a.attisdropped AND a.attname=ANY(entry.approved_columns)
            ) THEN
                RAISE EXCEPTION 'Approved columns drifted for %.%',entry.nspname,entry.relname;
            END IF;
            IF missing_sql IS NOT NULL THEN
                EXECUTE format('GRANT SELECT (%s) ON TABLE %I.%I TO %I',missing_sql,entry.nspname,entry.relname,reader);
            END IF;
            IF EXISTS (
                SELECT 1 FROM pg_attribute a WHERE a.attrelid=entry.oid AND a.attnum>0 AND NOT a.attisdropped
                  AND a.attname<>ALL(entry.approved_columns) AND has_column_privilege(reader,entry.oid,a.attnum,'SELECT')
            ) THEN
                RAISE EXCEPTION 'Unapproved columns remain readable on %.%',entry.nspname,entry.relname;
            END IF;
        END IF;

        IF entry.relrowsecurity THEN
            IF EXISTS (
                SELECT 1 FROM pg_policy p WHERE p.polrelid=entry.oid AND NOT p.polpermissive
                  AND p.polcmd IN ('r','*') AND p.polroles && ARRAY[0::oid,to_regrole(reader)::oid]
            ) THEN
                RAISE EXCEPTION 'Restrictive policy affects business reads on %.%',entry.nspname,entry.relname;
            END IF;
            IF existing_policy IS NULL THEN
                EXECUTE format('CREATE POLICY ops_mcp_business_reader_select ON %I.%I FOR SELECT TO %I USING (true)',
                               entry.nspname,entry.relname,reader);
            END IF;
        END IF;
    END LOOP;

    IF EXISTS (
        SELECT 1 FROM pg_namespace n WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND has_schema_privilege(reader,n.oid,'CREATE')
    ) OR EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND has_schema_privilege(reader,n.oid,'USAGE')
          AND CASE
              WHEN c.relkind='S' THEN has_sequence_privilege(reader,c.oid,'USAGE, SELECT, UPDATE')
              WHEN c.relkind IN ('r','p','v','m','f') THEN
                   has_table_privilege(reader,c.oid,'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN, SELECT WITH GRANT OPTION')
                   OR has_any_column_privilege(reader,c.oid,'INSERT, UPDATE, REFERENCES, SELECT WITH GRANT OPTION')
                   OR ((n.nspname NOT IN ('amux','public') OR c.relkind NOT IN ('r','p'))
                       AND has_any_column_privilege(reader,c.oid,'SELECT'))
              ELSE false
          END
    ) THEN
        RAISE EXCEPTION 'Business reader has writes, delegation or access outside the approved relation types or schemas';
    END IF;
END
$reconcile$;

$definition$;
    REVOKE ALL ON FUNCTION ops_mcp_reader_admin.reconcile_business_reads() FROM PUBLIC, anon, authenticated, service_role;
    EXECUTE format('GRANT USAGE ON SCHEMA amux TO %I',reader);
    PERFORM ops_mcp_reader_admin.reconcile_business_reads();
    EXECUTE format('SET LOCAL ROLE %I',guard_role);
END
$bootstrap$;
