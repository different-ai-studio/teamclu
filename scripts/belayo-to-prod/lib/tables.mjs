// Authoritative FK-ordered table catalog for Belayo -> Hangzhou Prod migration.
//
// Scope: migrate ONLY TeamClu data belonging to an explicit allowlist of
// `target_org_ids` (~20 active orgs), preserving all UUIDs and filtering out
// saas-mono's customer/member rows (`admin_type = 1` without TeamClu actors).
//
// Every `amux.*` base table present on Belayo must appear in either
// `MIGRATION_TABLES` or `SKIPPED_AMUX_TABLES`. `01-precheck.mjs` enforces this
// invariant so newly added tables are never silently dropped.

/**
 * Read-only query to discover all Belayo organizations that have actual
 * TeamClu (`amux.*`) usage (teams, apps, sessions, or actors).
 */
export function discoverActiveOrgsSql({ hasApps = true } = {}) {
  const appsCountExpr = hasApps
    ? "(SELECT count(*)::int FROM amux.apps ap WHERE ap.org_id = o.id)"
    : "0";
  const appsExistsClause = hasApps
    ? "\n   OR EXISTS (SELECT 1 FROM amux.apps ap WHERE ap.org_id = o.id)"
    : "";
  return `
SELECT
  o.id::text AS id,
  coalesce(o.name, '') AS name,
  (SELECT count(*)::int FROM amux.teams t WHERE t.oid = o.id) AS teams,
  (SELECT count(*)::int FROM amux.actors a JOIN amux.teams t ON t.id = a.team_id WHERE t.oid = o.id) AS actors,
  (SELECT count(*)::int FROM amux.sessions s JOIN amux.teams t ON t.id = s.team_id WHERE t.oid = o.id) AS sessions,
  ${appsCountExpr} AS apps,
  (SELECT count(*)::int FROM public.users u WHERE u.org_id = o.id AND u.deleted_at IS NULL AND coalesce(u.admin_type, 1) >= 2) AS staff_users
FROM public.orgs o
WHERE EXISTS (SELECT 1 FROM amux.teams t WHERE t.oid = o.id)${appsExistsClause}
ORDER BY sessions DESC, apps DESC, teams DESC, o.id ASC
`;
}

/**
 * Shared SQL CTE prefix defining the exact closure of orgs, teams, users,
 * actors, sessions, ideas, and apps for the migration batch.
 *
 * Parameter: `:org_ids` is bound by the caller as a PostgreSQL `uuid[]` literal.
 */
export function scopeCteSql(orgIdsArrayLiteral) {
  return `
WITH target_orgs AS (
  SELECT unnest(${orgIdsArrayLiteral}::uuid[]) AS id
),
target_teams AS (
  SELECT t.id, t.oid
  FROM amux.teams t
  JOIN target_orgs o ON o.id = t.oid
),
target_actors AS (
  SELECT a.id, a.team_id, a.user_id, a.actor_type
  FROM amux.actors a
  JOIN target_teams tt ON tt.id = a.team_id
),
target_apps AS (
  SELECT ap.id, ap.org_id, ap.created_by_user_id
  FROM amux.apps ap
  JOIN target_orgs o ON o.id = ap.org_id
),
target_public_users AS (
  SELECT u.id, u.auth_user_id, u.org_id, u.admin_type
  FROM public.users u
  JOIN target_orgs o ON o.id = u.org_id
  WHERE u.deleted_at IS NULL
    AND (
      coalesce(u.admin_type, 1) >= 2
      OR EXISTS (
        SELECT 1 FROM target_actors ta
        WHERE ta.user_id = u.id OR ta.user_id = u.auth_user_id
      )
    )
),
target_auth_user_ids AS (
  SELECT DISTINCT uid AS id FROM (
    SELECT id AS uid FROM target_public_users
    UNION
    SELECT auth_user_id AS uid FROM target_public_users WHERE auth_user_id IS NOT NULL
    UNION
    SELECT user_id AS uid FROM target_actors WHERE user_id IS NOT NULL
    UNION
    SELECT created_by_user_id AS uid FROM target_apps WHERE created_by_user_id IS NOT NULL
  ) s
  WHERE uid IS NOT NULL
),
target_sessions AS (
  SELECT s.id, s.team_id
  FROM amux.sessions s
  JOIN target_teams tt ON tt.id = s.team_id
),
target_ideas AS (
  SELECT i.id, i.team_id
  FROM amux.ideas i
  JOIN target_teams tt ON tt.id = i.team_id
),
target_skills AS (
  SELECT sk.id
  FROM amux.team_skills sk
  JOIN target_teams tt ON tt.id = sk.team_id
),
target_capability_packs AS (
  SELECT cp.id
  FROM amux.team_capability_packs cp
  JOIN target_teams tt ON tt.id = cp.team_id
),
target_path_acls AS (
  SELECT acl.id
  FROM amux.amuxc_path_acl acl
  JOIN target_teams tt ON tt.id = acl.team_id
),
target_app_cron_jobs AS (
  SELECT j.id
  FROM amux.app_cron_jobs j
  JOIN target_apps ap ON ap.id = j.app_id
)
`;
}

/**
 * Ordered list of tables to export from Belayo and import into Hangzhou Prod.
 * `whereSql` filters alias `t` using the CTEs in `scopeCteSql`.
 * `optional` tables may not exist on older Belayo schemas (precheck reports them).
 */
export const MIGRATION_TABLES = [
  // ── G0: Tenant & Identity Foundation ───────────────────────────────────
  { group: "G0", schema: "public", table: "orgs", whereSql: "t.id IN (SELECT id FROM target_orgs)" },
  { group: "G0", schema: "auth", table: "users", whereSql: "t.id IN (SELECT id FROM target_auth_user_ids)" },
  { group: "G0", schema: "public", table: "users", whereSql: "t.id IN (SELECT id FROM target_public_users)" },
  { group: "G0", schema: "public", table: "email_users_links", whereSql: "t.org_id IN (SELECT id FROM target_orgs) AND t.user_id IN (SELECT id FROM target_auth_user_ids)", optional: true },
  { group: "G0", schema: "public", table: "roles", whereSql: "t.org_id IN (SELECT id FROM target_orgs)" },
  { group: "G0", schema: "amux", table: "org_roles_users", whereSql: "t.org_id IN (SELECT id FROM target_orgs) AND t.user_id IN (SELECT id FROM target_auth_user_ids)", optional: true },

  // ── G2: Teams, Actors, Members, Agents, Workspaces ─────────────────────
  { group: "G2", schema: "amux", table: "teams", whereSql: "t.id IN (SELECT id FROM target_teams)" },
  { group: "G2", schema: "amux", table: "team_roles", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G2", schema: "amux", table: "team_workspace_config", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G2", schema: "amux", table: "actors", whereSql: "t.id IN (SELECT id FROM target_actors)" },
  { group: "G2", schema: "amux", table: "members", whereSql: "t.id IN (SELECT id FROM target_actors)" },
  { group: "G2", schema: "amux", table: "agents", whereSql: "t.id IN (SELECT id FROM target_actors)" },
  { group: "G2", schema: "amux", table: "agent_runtimes", whereSql: "t.agent_actor_id IN (SELECT id FROM target_actors)", optional: true },
  { group: "G2", schema: "amux", table: "team_members", whereSql: "t.team_id IN (SELECT id FROM target_teams)" },
  { group: "G2", schema: "amux", table: "team_member_roles", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G2", schema: "amux", table: "agent_member_access", whereSql: "t.agent_id IN (SELECT id FROM target_actors) OR t.member_id IN (SELECT id FROM target_actors)", optional: true },
  { group: "G2", schema: "amux", table: "agent_role_access", whereSql: "t.agent_actor_id IN (SELECT id FROM target_actors)", optional: true },
  { group: "G2", schema: "amux", table: "workspaces", whereSql: "t.team_id IN (SELECT id FROM target_teams)" },

  // ── G3: Collaboration, Ideas, Sessions, Messages ───────────────────────
  { group: "G3", schema: "amux", table: "ideas", whereSql: "t.id IN (SELECT id FROM target_ideas)" },
  { group: "G3", schema: "amux", table: "idea_activities", whereSql: "t.idea_id IN (SELECT id FROM target_ideas)", optional: true },
  { group: "G3", schema: "amux", table: "idea_likes", whereSql: "t.idea_id IN (SELECT id FROM target_ideas)", optional: true },
  { group: "G3", schema: "amux", table: "sessions", whereSql: "t.id IN (SELECT id FROM target_sessions)" },
  { group: "G3", schema: "amux", table: "session_participants", whereSql: "t.session_id IN (SELECT id FROM target_sessions)" },
  { group: "G3", schema: "amux", table: "session_read_markers", whereSql: "t.session_id IN (SELECT id FROM target_sessions)", optional: true },
  { group: "G3", schema: "amux", table: "session_mutes", whereSql: "t.session_id IN (SELECT id FROM target_sessions)", optional: true },
  { group: "G3", schema: "amux", table: "messages", whereSql: "t.session_id IN (SELECT id FROM target_sessions)" },
  { group: "G3", schema: "amux", table: "shortcuts", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G3", schema: "amux", table: "notification_prefs", whereSql: "t.user_id IN (SELECT id FROM target_auth_user_ids)", optional: true },
  { group: "G3", schema: "amux", table: "team_invites", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G3", schema: "amux", table: "team_join_links", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },

  // ── G4: Knowledge Base & Wiki Maintainer ───────────────────────────────
  { group: "G4", schema: "amux", table: "amuxc_blobs", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G4", schema: "amux", table: "amuxc_files", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G4", schema: "amux", table: "amuxc_file_versions", whereSql: "t.file_id IN (SELECT id FROM amux.amuxc_files WHERE team_id IN (SELECT id FROM target_teams))", optional: true },
  { group: "G4", schema: "amux", table: "amuxc_path_acl", whereSql: "t.id IN (SELECT id FROM target_path_acls)", optional: true },
  { group: "G4", schema: "amux", table: "amuxc_path_acl_grants", whereSql: "t.acl_id IN (SELECT id FROM target_path_acls)", optional: true },
  { group: "G4", schema: "amux", table: "amuxc_path_acl_role_grants", whereSql: "t.acl_id IN (SELECT id FROM target_path_acls)", optional: true },
  { group: "G4", schema: "amux", table: "amuxc_document_trash", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G4", schema: "amux", table: "wiki_maintainer_configs", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G4", schema: "amux", table: "wiki_maintainer_checkpoints", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G4", schema: "amux", table: "wiki_maintainer_state", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G4", schema: "amux", table: "wiki_maintainer_uploads", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },

  // ── G5: Skills, MCP, Capability Packs, Credits ─────────────────────────
  { group: "G5", schema: "amux", table: "team_skills", whereSql: "t.id IN (SELECT id FROM target_skills)", optional: true },
  { group: "G5", schema: "amux", table: "team_skill_versions", whereSql: "t.skill_id IN (SELECT id FROM target_skills)", optional: true },
  { group: "G5", schema: "amux", table: "team_skill_installs", whereSql: "t.skill_id IN (SELECT id FROM target_skills)", optional: true },
  { group: "G5", schema: "amux", table: "team_mcp_servers", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G5", schema: "amux", table: "team_mcp_installs", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  // Client-side E2E encrypted with team's own secret.key (copied verbatim).
  { group: "G5", schema: "amux", table: "team_env_secrets", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G5", schema: "amux", table: "team_capability_packs", whereSql: "t.id IN (SELECT id FROM target_capability_packs)", optional: true },
  { group: "G5", schema: "amux", table: "team_capability_pack_skills", whereSql: "t.pack_id IN (SELECT id FROM target_capability_packs)", optional: true },
  { group: "G5", schema: "amux", table: "team_capability_pack_connectors", whereSql: "t.pack_id IN (SELECT id FROM target_capability_packs)", optional: true },
  { group: "G5", schema: "amux", table: "team_capability_pack_installs", whereSql: "t.pack_id IN (SELECT id FROM target_capability_packs)", optional: true },
  { group: "G5", schema: "amux", table: "team_credit_balance", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G5", schema: "amux", table: "team_credit_settings", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G5", schema: "amux", table: "member_credit_quota", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G5", schema: "amux", table: "credit_ledger", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },
  { group: "G5", schema: "amux", table: "ai_usage_logs", whereSql: "t.team_id IN (SELECT id FROM target_teams)", optional: true },

  // ── G6: Apps Platform (marked infra_profile='belayo', secrets re-sealed)
  { group: "G6", schema: "amux", table: "apps", whereSql: "t.id IN (SELECT id FROM target_apps)", optional: true },
  { group: "G6", schema: "amux", table: "app_member_access", whereSql: "t.app_id IN (SELECT id FROM target_apps)", optional: true },
  { group: "G6", schema: "amux", table: "app_links", whereSql: "t.app_id IN (SELECT id FROM target_apps)", optional: true },
  { group: "G6", schema: "amux", table: "app_grants", whereSql: "t.app_id IN (SELECT id FROM target_apps)", optional: true },
  { group: "G6", schema: "amux", table: "app_delegations", whereSql: "t.source_agent_id IN (SELECT id FROM target_actors)", optional: true },
  { group: "G6", schema: "amux", table: "app_forge_repos", whereSql: "t.app_id IN (SELECT id FROM target_apps)", optional: true },
  { group: "G6", schema: "amux", table: "app_env_vars", whereSql: "t.app_id IN (SELECT id FROM target_apps)", optional: true },
  { group: "G6", schema: "amux", table: "app_secrets", whereSql: "t.app_id IN (SELECT id FROM target_apps)", optional: true },
  { group: "G6", schema: "amux", table: "app_cron_jobs", whereSql: "t.id IN (SELECT id FROM target_app_cron_jobs)", optional: true },
  { group: "G6", schema: "amux", table: "app_cron_runs", whereSql: "t.job_id IN (SELECT id FROM target_app_cron_jobs)", optional: true },
  { group: "G6", schema: "amux", table: "app_agent_sessions", whereSql: "t.app_id IN (SELECT id FROM target_apps)", optional: true },
  { group: "G6", schema: "amux", table: "app_actions", whereSql: "t.app_id IN (SELECT id FROM target_apps)", optional: true },
  { group: "G6", schema: "amux", table: "app_lifecycle_operations", whereSql: "t.app_id IN (SELECT id FROM target_apps)", optional: true },
];

/**
 * Tables in `amux` intentionally NOT migrated (ephemeral runtime state,
 * environment-global config, telemetry, or generated fresh in G1).
 */
export const SKIPPED_AMUX_TABLES = new Set([
  // Generated synthetically during export (G1) to avoid stale Belayo SSO rows
  "sso_org_bindings",
  "sso_identities",
  "sso_flows",
  "sso_suite_tickets",
  "sso_directory_apps",
  "wecom_app_login_flows",
  "wecom_app_login_spent_codes",
  "wecom_email_link_flows",
  "wecom_revoked_subjects",
  "wecom_email_link_challenges",
  "wecom_account_sessions",
  "wecom_bot_leases",
  // Ephemeral / device-bound runtime tables
  "device_logins",
  "app_copy_jobs",
  "app_copy_snapshots",
  "client_presence",
  "device_push_tokens",
  "live_activity_tokens",
  "push_idempotency",
  "amuxc_upload_sessions",
  "amuxc_access_log",
  "credit_reservation",
  "actor_client_versions",
  "actor_message_feedback",
  "actor_session_report",
  "actor_skill_usage",
  // Environment-global or deprecated tables
  "deployment_settings",
  "guest_device_teams",
  "idea_external_refs",
  "marketplace_skills",
  "marketplace_skill_versions",
  "permission_roles",
  "permissions",
  "support_grants",
  "support_identities",
  "support_agents",
  // Hangzhou-only / post-Belayo-freeze feature tables (absent on Belayo):
  // Skill approvals, App API Gateway, and App Multi-Environment (B1/Stage 1-4B).
  "approval_connections",
  "approval_actions",
  "approval_action_roles",
  "approval_requests",
  "action_session_scopes",
  "app_api_environments",
  "app_api_callers",
  "app_api_signing_keys",
  "app_api_jobs",
  "app_api_gateway_releases",
  "app_api_gateway_candidates",
  "app_api_audit_events",
  "app_api_idempotency",
  "app_api_stage_one_routes",
  "app_api_stage_one_route_callers",
  "app_api_stage_one_idempotency",
  "app_api_stage_one_deploy_receipts",
  "app_api_direct_routes",
  "app_api_enrollments",
  "app_api_key_jobs",
  "app_api_writer_scope",
  "app_api_documents",
  "app_api_operations",
  "app_api_operation_versions",
  "app_api_catalog_receipts",
  "app_api_document_publications",
  "app_api_operation_routes",
  "app_api_operation_receipts",
  "app_api_requests",
  "app_api_request_items",
  "app_api_request_audit",
  "app_api_confirmations",
  "app_api_environment_operations",
  "app_api_environment_identities",
  "app_api_environment_edges",
  "app_api_environment_edge_attempts",
  "app_api_environment_edge_audit",
  "app_api_identity_retirements",
  "app_api_issuance_requests",
  "app_api_scoped_placements",
  "app_api_scoped_origins",
  "app_api_scoped_key_jobs",
  "app_api_scoped_observations",
  "app_api_scoped_withdrawals",
  "app_api_withdrawal_queue",
  "app_environments",
  "app_environment_migrations",
  "app_environment_bindings",
  "app_environment_deployments",
  "app_environment_creation",
  "app_environment_cutovers",
  "app_environment_permissions",
  "app_environment_permission_audit",
  "app_environment_gateways",
  "app_environment_gateway_audit",
  "app_environment_registrations",
  "app_environment_runtime",
  "app_environment_variables",
  "app_environment_operations",
  "app_environment_drains",
  "app_environment_logouts",
  "app_environment_references",
  "app_environment_purges",
  "app_secret_mode",
  "app_secret_retirements",
  "app_recycle_batches",
  "environment_cron_claims",
  // Hangzhou-only tables created after the Belayo freeze (absent on Belayo, nothing to migrate)
  "team_memories",
  "team_memory_candidates",
  "app_releases",
  "app_release_references",
  "app_release_reclaim_claims",
  "app_release_archive_recoveries",
  "fc_write_permits",
  "app_fc_references",
  "app_fc_scans",
  "ui_templates",
  "app_views",
  "app_change_requests",
  "app_change_executions",
  "app_change_policies",
  "app_release_inputs",
  "promotion_permits",
  "partners",
  "partner_capability_packs",
  "partner_capability_pack_skills",
  "partner_capability_pack_connectors",
  "partner_capability_pack_revisions",
  "team_applied_knowledge_seeds",
]);

/**
 * Post-Belayo-freeze Hangzhou-only table prefixes (never deployed to Belayo).
 */
export const SKIPPED_AMUX_PREFIXES = ["app_api_", "app_environment_"];

export function isSkippedAmuxTable(tableName) {
  return (
    SKIPPED_AMUX_TABLES.has(tableName) ||
    SKIPPED_AMUX_PREFIXES.some((prefix) => tableName.startsWith(prefix))
  );
}

export function fqName(entry) {
  return `${entry.schema}.${entry.table}`;
}
