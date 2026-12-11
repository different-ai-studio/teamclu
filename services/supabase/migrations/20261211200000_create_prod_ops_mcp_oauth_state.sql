-- Hangzhou platform OAuth store, based on services/ops-mcp/sql/oauth-state.sql
-- from source 95cded4badb2707ce2da41a39d3f9fbd92fc5406.
-- The credential custodian provisions the password through the separate ACK handoff.
DO $prod_ops_mcp_oauth_state$
DECLARE
    runtime_role oid;
BEGIN
    -- The production ACK Job sets this application name. Other release paths
    -- use the same database name. The Job must also pass the identity checks.
    IF current_database() <> 'teamclu_platform'
       OR current_setting('application_name') <> 'teamclu-db-migrate-psql' THEN
        RETURN;
    END IF;

    IF current_user <> 'teamclu_platform_admin'
       OR session_user <> 'teamclu_platform_admin'
       OR pg_is_in_recovery() THEN
        RAISE EXCEPTION 'OAuth state migration requires the platform administrator on the platform primary';
    END IF;

    IF to_regnamespace('ops_mcp') IS NOT NULL OR to_regrole('teamclu_prod_ops_mcp') IS NOT NULL THEN
        RAISE EXCEPTION 'OAuth schema or login already exists; reconcile the state before release';
    END IF;

    CREATE ROLE teamclu_prod_ops_mcp LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
        NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD NULL;
    CREATE SCHEMA ops_mcp AUTHORIZATION teamclu_platform_admin;

    create table if not exists ops_mcp.oauth_records (
      model text not null,
      id_hash text not null,
      payload jsonb not null,
      expires_at timestamptz not null,
      primary key (model, id_hash)
    );

    create index if not exists oauth_records_expires_at_idx
      on ops_mcp.oauth_records (expires_at);
    create index if not exists oauth_records_model_uid_idx
      on ops_mcp.oauth_records (model, (payload ->> 'uid'));
    create index if not exists oauth_records_model_user_code_idx
      on ops_mcp.oauth_records (model, (payload ->> 'userCode'));
    create index if not exists oauth_records_model_grant_id_idx
      on ops_mcp.oauth_records (model, (payload ->> 'grantId'));

    create table if not exists ops_mcp.oauth_wecom_states (
      state_hash text primary key,
      uid text not null,
      expires_at timestamptz not null
    );

    create index if not exists oauth_wecom_states_expires_at_idx
      on ops_mcp.oauth_wecom_states (expires_at);

    REVOKE ALL PRIVILEGES ON SCHEMA ops_mcp FROM PUBLIC;
    GRANT ALL PRIVILEGES ON SCHEMA ops_mcp TO teamclu_prod_ops_mcp;
    GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA ops_mcp TO teamclu_prod_ops_mcp;
    GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ops_mcp TO teamclu_prod_ops_mcp;
    GRANT ALL PRIVILEGES ON ALL ROUTINES IN SCHEMA ops_mcp TO teamclu_prod_ops_mcp;
    ALTER DEFAULT PRIVILEGES FOR ROLE teamclu_platform_admin IN SCHEMA ops_mcp
        GRANT ALL PRIVILEGES ON TABLES TO teamclu_prod_ops_mcp;
    ALTER DEFAULT PRIVILEGES FOR ROLE teamclu_platform_admin IN SCHEMA ops_mcp
        GRANT ALL PRIVILEGES ON SEQUENCES TO teamclu_prod_ops_mcp;
    ALTER DEFAULT PRIVILEGES FOR ROLE teamclu_platform_admin IN SCHEMA ops_mcp
        GRANT ALL PRIVILEGES ON ROUTINES TO teamclu_prod_ops_mcp;

    runtime_role := to_regrole('teamclu_prod_ops_mcp');

    IF has_schema_privilege('teamclu_studio_reader', 'ops_mcp', 'USAGE')
       OR has_database_privilege(runtime_role, current_database(), 'CREATE')
       OR has_schema_privilege(runtime_role, 'net', 'USAGE')
       OR has_schema_privilege(runtime_role, '_selfhost', 'USAGE')
       OR EXISTS (
           SELECT 1 FROM pg_namespace n
           WHERE n.nspname NOT IN ('ops_mcp', 'information_schema')
             AND n.nspname !~ '^pg_'
             AND has_schema_privilege(runtime_role, n.oid, 'CREATE')
       ) OR EXISTS (
           SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname NOT IN ('ops_mcp', 'information_schema')
             AND n.nspname !~ '^pg_'
             AND has_schema_privilege(runtime_role, n.oid, 'USAGE')
             AND CASE
                 WHEN c.relkind = 'S' THEN
                     has_sequence_privilege(runtime_role, c.oid, 'USAGE, SELECT, UPDATE')
                 WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f') THEN
                     has_table_privilege(runtime_role, c.oid,
                        'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
                     OR has_any_column_privilege(runtime_role, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
                 ELSE false
             END
       ) OR EXISTS (
           SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE p.prosecdef AND n.nspname NOT IN ('ops_mcp', 'information_schema')
             AND n.nspname !~ '^pg_'
             AND has_schema_privilege(runtime_role, n.oid, 'USAGE')
             AND has_function_privilege(runtime_role, p.oid, 'EXECUTE')
       ) THEN
        RAISE EXCEPTION 'Unexpected effective privileges across the OAuth schema boundary';
    END IF;
END
$prod_ops_mcp_oauth_state$;
