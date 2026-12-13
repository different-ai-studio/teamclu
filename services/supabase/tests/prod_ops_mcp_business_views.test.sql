BEGIN;

CREATE TEMP TABLE test_prod_ops_mcp_business_target AS
SELECT current_database() = 'teamclu_platform'
   AND NOT (session_user = 'teamclu_dev_migration_runner'
            AND current_user = 'teamclu_dev_migration_owner')
   AND (
       current_setting('application_name') = 'teamclu-db-migrate-psql'
       OR to_regrole('teamclu_studio_reader') IS NOT NULL
          AND to_regnamespace('ops_mcp_business') IS NOT NULL
   ) AS enabled;

SELECT plan(8);
SELECT * FROM skip('Requires the Hangzhou Prod business projection fixture', 8)
WHERE NOT (SELECT enabled FROM test_prod_ops_mcp_business_target);

SELECT is(
    (SELECT count(*)::integer FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'ops_mcp_business' AND c.relkind = 'v'),
    84, 'each approved business relation has a projection'
) WHERE (SELECT enabled FROM test_prod_ops_mcp_business_target);

SELECT ok(
    EXISTS (
        SELECT 1 FROM pg_namespace n WHERE n.nspname = 'ops_mcp_business'
          AND pg_get_userbyid(n.nspowner) = 'teamclu_platform_admin'
          AND has_schema_privilege(to_regrole('teamclu_studio_reader')::oid, n.oid, 'USAGE')
          AND NOT has_schema_privilege(to_regrole('teamclu_studio_reader')::oid, n.oid,
                                       'CREATE, USAGE WITH GRANT OPTION')
          AND NOT EXISTS (
              SELECT 1 FROM aclexplode(n.nspacl) a
              WHERE a.grantee <> n.nspowner AND (a.grantee <> to_regrole('teamclu_studio_reader')::oid
                  OR a.privilege_type <> 'USAGE' OR a.is_grantable)
          )
    ),
    'only Studio reader has nondelegable USAGE and the platform admin owns the schema'
) WHERE (SELECT enabled FROM test_prod_ops_mcp_business_target);

SELECT ok(NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ops_mcp_business' AND (
        c.relkind <> 'v' OR pg_get_userbyid(c.relowner) <> 'teamclu_platform_admin'
        OR NOT coalesce(c.reloptions @> ARRAY['security_barrier=true'], false)
        OR coalesce(c.reloptions @> ARRAY['security_invoker=true'], false)
        OR pg_relation_is_updatable(c.oid, true) <> 0
        OR NOT has_table_privilege(to_regrole('teamclu_studio_reader')::oid, c.oid, 'SELECT')
        OR has_table_privilege(to_regrole('teamclu_studio_reader')::oid, c.oid,
             'SELECT WITH GRANT OPTION, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
        OR has_any_column_privilege(to_regrole('teamclu_studio_reader')::oid, c.oid, 'INSERT, UPDATE')
        OR EXISTS (
            SELECT 1 FROM aclexplode(c.relacl) a
            WHERE a.grantee <> c.relowner AND (a.grantee <> to_regrole('teamclu_studio_reader')::oid
                OR a.privilege_type <> 'SELECT' OR a.is_grantable)
        )
    )
), 'all projections have security barrier and nondelegable read-only Studio grants'
) WHERE (SELECT enabled FROM test_prod_ops_mcp_business_target);

SELECT ok(NOT EXISTS (
    SELECT 1
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ops_mcp_business' AND NOT EXISTS (
        SELECT 1
        FROM pg_rewrite w
        JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass
          AND d.objid = w.oid AND d.refclassid = 'pg_class'::regclass
        JOIN pg_class source ON source.oid = d.refobjid
        JOIN pg_namespace source_ns ON source_ns.oid = source.relnamespace
        WHERE w.ev_class = c.oid AND source.relkind = 'r'
          AND source_ns.nspname IN ('amux', 'public') AND source.relname = c.relname
    )
), 'every view reads its source-backed business relation'
) WHERE (SELECT enabled FROM test_prod_ops_mcp_business_target);

SELECT ok(NOT EXISTS (
    SELECT 1
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON c.oid = a.attrelid AND a.attnum > 0 AND NOT a.attisdropped
    JOIN (VALUES
        ('app_cron_jobs','headers'), ('app_env_vars','value'), ('app_env_vars','ciphertext'),
        ('app_lifecycle_operations','token'), ('apps','deploy_token'), ('apps','custom_domain_token'),
        ('device_push_tokens','token'), ('live_activity_tokens','token'),
        ('sso_directory_apps','permanent_code'), ('sso_org_bindings','permanent_code'),
        ('team_invites','token'), ('team_join_links','token'), ('team_mcp_servers','args'),
        ('team_mcp_servers','url'), ('team_mcp_servers','headers'), ('team_mcp_servers','env'),
        ('team_workspace_config','git_token'), ('wiki_maintainer_state','publish_token_hash')
    ) excluded(view_name, column_name) ON excluded.view_name = c.relname AND excluded.column_name = a.attname
    WHERE n.nspname = 'ops_mcp_business'
), 'excluded mixed columns are absent from projections'
) WHERE (SELECT enabled FROM test_prod_ops_mcp_business_target);

SELECT ok(NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ops_mcp_business' AND c.relname IN (
        'app_secrets','device_logins','sso_flows','sso_suite_tickets','team_env_secrets',
        'wecom_app_login_flows','wecom_app_login_spent_codes','actor_directory'
    )
), 'whole credential stores and the composite directory view stay outside the projection'
) WHERE (SELECT enabled FROM test_prod_ops_mcp_business_target);

SELECT is(
    (SELECT count(*)::integer FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'ops_mcp_business'),
    0, 'business schema contains no routines'
) WHERE (SELECT enabled FROM test_prod_ops_mcp_business_target);

SELECT ok(
    EXISTS (
        SELECT 1 FROM pg_roles WHERE rolname = 'teamclu_studio_reader' AND rolcanlogin
          AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
    )
    AND NOT pg_has_role(to_regrole('teamclu_studio_reader')::oid,
        to_regrole('teamclu_platform_admin')::oid, 'SET, USAGE'),
    'Studio runtime cannot acquire platform admin privileges'
) WHERE (SELECT enabled FROM test_prod_ops_mcp_business_target);

SELECT * FROM finish();
ROLLBACK;
