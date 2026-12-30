import { promotionApply, type PromotionApplyInput } from "../../app-environments/request-apply.js";
import { readApigConfig } from "../../app-api/apig-controller.js";
import { assertFcVersionConfig } from "../../app-environments/fc-adopt.js";
import { makeRollbackRepo } from "../../app-environments/fc-rollback.js";
import { createFcEvidenceReader } from "../../app-environments/fc-evidence.js";
import { createFcReconciler } from "../../app-environments/fc-reconcile.js";
import { candidateDeployment, verifyRecoveredCandidate } from "../../app-environments/fc-candidate.js";
import { resolveAppPlatform } from "../index.js";
import { aliasCheckpoints, createFcSwitch, protectLatest } from "../../app-environments/fc-switch.js";
import { fcGatewayPolicy } from "../../apps-vanity.js";
import { readAppsOriginAuthConfig, usesPrivateFcOrigin } from "../../apps-origin-auth.js";
import { b1Enabled } from "../../app-api/b1-gate.js";
import { prepareB1Deployment } from "../../app-api/b1-deployment.js";
import { releaseEvidenceAttempt, deploymentRelease, requireSource, unknownRelease, verifiedReceipt, type DeploySource } from "../../app-environments/deployment-release.js";
import { checkBuildProof, type BuildProof } from "../../app-environments/artifact-proof.js";
import { recycleBatch } from "../../app-environments/recycle.js";
import { activateEnvironmentLogin } from "../../app-environments/uninstall.js";
import { manageEnvironmentCron, requireServiceScope, serviceCursor } from "../../app-environments/service-scope.js";
import { runtimeEntry, runtimeIdentity } from "../../app-environments/runtime-auth.js";
import { immutableImageDigest } from "../../provisioning/apps-registry.js";
import { resolveRuntimeTarget } from "../../app-environments/runtime.js";
import { appEnvironmentMode } from "../../app-environments/management.js";
import { isBindingRevision } from "../../app-environments/access.js";
import { environmentOperations, type EnvironmentOperations, type OperationFence } from "../../app-environments/operations.js";
import { assertFence, environmentCommit, finalizeRequestHash, operationFence } from "../../app-environments/fence.js";
import { reserveEnvironmentDeploy } from "../../provisioning/app-deploy-preflight.js";
import { cleanupStagedAppArchives, isHostedRepositoryId } from "../deps.js";
import {
  finishStageOneDeployment,
  readStageOneDeploymentEnrollment,
  registryDeploymentAllowed,
  stripStageOneDeployEnv,
} from "../../app-api/deploy-receipt.js";
import { readStageOneManagementConfig, stageOneAppAllowed } from "../../app-api/stage-one.js";
import { getAppRdsEvidence, parseRdsWindow } from "../aliyun/rds-diagnostics.js";
import { syncAppViews } from "../../supabase-repo/app-views.js";
/**
 * The app platform's business operations: create, read, update and delete
 * apps; who may do what to them; deploy, environment, cron, storage, logs and
 * data.
 *
 * P2.4a of docs/specs/2026-11-25-app-platform-p2-de-team.md moved these out of
 * supabase-repo.ts unchanged; `makeAppsRepo` is spread into the business
 * repository, so `this` is still the whole repository. P2.4b takes the TeamClu
 * parts (teams, actors, workspaces, sessions) out behind AppTenantHooks.
 */
import { infraEnv, InfraProfileError, normalizeInfraProfile, orgInfraProfile } from "../infra.js";
import {
  JOB_COLUMNS as CRON_JOB_COLUMNS,
  executeAppCronJob,
} from "../../app-cron-runner.js";
import { APP_CRON_SIGNING_KEY_KIND, APP_CRON_SIGNING_KEY_ENV, ensureAppCronSigningKey } from "../../app-cron-signing.js";
import {
  assertTimeZone,
  computeNextRun,
  parseCronExpression,
} from "../../app-cron-schedule.js";
import {
  MAX_ENV_VARS_PER_APP,
  parseEnvKey,
  parseEnvValue,
} from "../../app-env.js";
import {
  assertLifecycleAvailable,
  lifecycleRpc,
  operationView,
} from "../../app-lifecycle.js";
import {
  type AppPermissionLevel,
  appLevelAtLeast,
  callCallerAppAccess,
} from "../../app-permission.js";
import {
  appsRegion,
} from "../../app-platform/region.js";
import {
  type AppAuthInfo,
  buildAppAuthInfo,
} from "../../apps-auth-info.js";
import {
  type AuthScope,
  parseAuthRules,
  parseAuthScope,
  validateAuthPathConfig,
} from "../../apps-auth-paths.js";
import {
  customDomainRecords,
  makeDomainToken,
  normalizeCustomDomain,
  verificationTxtName,
  verifyDomainOwnership,
} from "../../apps-custom-domain.js";
import {
  resolveAppFunctionName,
} from "../../apps-function-identity.js";
import {
  appDeploymentOriginHost,
} from "../../apps-origin-auth.js";
import {
  invalidateAppHosts,
} from "../../apps-vanity.js";
import { appFcPage, parseAppFcQuery } from "../../provisioning/app-fc-observability.js";
import {
  ApiError,
} from "../../http-utils.js";
import {
  type AuthMode,
  applyAuthModeChange,
  buildPlatformAuthEnv,
  parseAuthAudience,
  parseAuthMode,
} from "../../provisioning/app-auth-mode.js";
import {
  type AppDataTarget,
  type FilterOp,
  decodeRowKey,
  describeDbError,
  parsePageLimit,
  type ReadRowsResult,
} from "../../provisioning/app-data-db.js";
import {
  type AppDataSqlResult,
  type AppDataTableDetails,
  parseAppDataSql,
  parseAppDataSqlOperationId,
} from "../../provisioning/app-data-sql-contract.js";
import { appConnectionString, withDatabaseName, resolveAppConnectionString, readAppsAppUrl, readAppsAdminUrl } from "../../provisioning/app-postgres.js";
import { checkEnvironmentSuspension, retireAppDatabaseRoles } from "../../provisioning/app-database-retirement.js";
import { readBoundRuntime, resolveDatabasePassword } from "../../provisioning/app-database-secret.js";
import { resolveRuntimeSecrets } from "../../provisioning/app-runtime-secrets.js";
import { readEvidenceCredential, secretModeEnabled } from "../../provisioning/environment-secrets.js";
import { baselineEntry, existingFcEntry, resourceTarget, databaseReservation, functionBinding, type ResourceTarget } from "../../app-environments/resources.js";
import { environmentUnavailable, resolveTarget, type Target } from "../../app-environments/resolve.js";
import type { AppDataSqlRepository, AppEnvironmentRepository, AppEnvironmentSummary } from "../../repository-contract.js";
import {
  type TeardownAppDeps,
  teardownAppResources,
} from "../../provisioning/app-delete.js";
import {
  isAppDeployPreflightExpired,
  isElapsedAppPreflight,
  preflightAppDeploy as checkAppDeployPreflight,
  verifyAppDeployPreflight,
} from "../../provisioning/app-deploy-preflight.js";
import {
  reclaimStaleDeploy,
  supabaseReclaimStore,
} from "../../provisioning/app-deploy-reclaim.js";
import {
  appOssObjectName,
  unknownDeploymentOutcome,
  assertDeployAllowed,
  effectiveRuntimeEnv,
  buildAppActionEnv,
  buildAppStorageEnv,
  checkDeployInProgress,
  deployUnavailable,
  needsDatabase,
  parseAppDeployDeclaration,
  isContainerKind,
  parseArtifactVerification,
  parseDeployToken,
  parseDeployedImage,
  parseOptionalGitCommitSha,
  readAppsCloudApiUrl,
  withStageOneFinalizeDeadline,
} from "../../provisioning/app-deploy.js";
import {
  isLegalFcTransition,
} from "../../provisioning/app-fc-status.js";
import {
  appFileKey,
  appFilesPrefix,
  normalizeAppFolderPrefix,
} from "../../provisioning/app-files.js";
import {
  checkedLogDestination,
  type AppLogKind,
} from "../../provisioning/app-logs.js";
import {
  MAX_MIGRATIONS,
  MIGRATION_NAME,
  parseAppMigrations,
} from "../../provisioning/app-migrations.js";
import {
  type AppLanguage,
} from "../../provisioning/app-runtime-catalog.js";
import {
  driftFields,
  projectFunction,
  projectOriginSecurity,
  providerErrorCode,
} from "../../provisioning/app-runtime-info.js";
import {
  readRuntimeObservations,
} from "../../provisioning/app-runtime-observations.js";
import {
  APP_ACTION_TOKEN_KIND,
  APP_STORAGE_TOKEN_KIND,
  deleteAppSecretSupabase,
  open as openAppSecret,
  putAppSecretSupabase,
  readAppSecretsEncryptionKey,
  seal as sealAppSecret,
} from "../../provisioning/app-secrets.js";
import {
  type AppStorageOps,
  isOverQuota,
} from "../../provisioning/app-storage.js";
import {
  encodeCursor,
} from "../../routing-utils.js";
import { entryBinding } from "../../app-environments/entry.js";
import {
  APP_COLUMNS,
  APP_ENVIRONMENT_COLUMNS,
  chunkedIn,
  appFunctionTargetFromRow,
  appIso,
  slugify,
} from "../../supabase-repo/shared.js";
import {
  clientProvisionError,
  isLegalStatusTransition,
} from "../../validation/app-status.js";
import {
  parseAppType,
} from "../../validation/app-type.js";
import {
  randomBytes,
  randomUUID,
} from "node:crypto";

function variableScope(appId: string, environmentId: string, key: string) {
  return JSON.stringify(["teamclu.app_environment_variables", 2, appId.toLowerCase(), environmentId, key]);
}

/** Allocated code rows must not enter a historical worker's UUID fallback. */
function validateAllocatedAppIdentity(row: any, forCleanup = false): void {
  const target = appFunctionTargetFromRow(row);
  resolveAppFunctionName({ ...target, fcFunctionName: row.fc_function_name, legacyFallback: "uuid" });
  // An initial deploy_error may precede allocation; cleanup cannot use that exception.
  if (target.functionNamingMode !== "legacy" && !row.fc_function_name
      && ((row.fc_status && row.fc_status !== "not_deployed" && (forCleanup || row.fc_status !== "deploy_error")) || row.fc_endpoint || row.env_deployed_at || row.start_spec)) {
    throw new ApiError(409, "invalid_app_function_identity", "invalid app function identity");
  }
}

/**
 * The client-facing shape of an app's custom domain.
 *
 * The DNS records ride along on every response so a client never reconstructs
 * them — the TXT value embeds a token it would otherwise have to remember
 * across requests.
 */
function customDomainView(row: any) {
  const domain = (row.custom_domain ?? null) as string | null;
  return {
    domain,
    verified: Boolean(row.custom_domain_verified_at),
    verifiedAt: row.custom_domain_verified_at ?? null,
    dns: domain
      ? customDomainRecords({ id: row.id, environmentCode: row.environment_code, slug: row.slug, appCode: row.app_code, usesAppCodeDomain: row.uses_app_code_domain, functionNamingMode: appFunctionTargetFromRow(row).functionNamingMode }, domain, row.custom_domain_token ?? "")
      : [],
  };
}

function mapAppCronJobRow(r: any) {
  return {
    id: r.id,
    appId: r.app_id,
    name: r.name,
    enabled: Boolean(r.enabled),
    // `schedule` on the wire, `schedule_expr` in the column: the column name
    // exists to leave room for a second kind of schedule later, and the API
    // should not have to be renamed if that ever happens.
    schedule: r.schedule_expr,
    timezone: r.timezone,
    method: r.method,
    path: r.path,
    headers: r.headers ?? {},
    body: r.body ?? null,
    timeoutMs: r.timeout_ms,
    lastRunAt: appIso(r.last_run_at),
    nextRunAt: appIso(r.next_run_at),
    createdAt: appIso(r.created_at)!,
    updatedAt: appIso(r.updated_at)!,
  };
}

function mapAppEnvRow(r: any) {
  return {
    key: r.key,
    isSecret: Boolean(r.is_secret),
    // A secret's value never leaves the server, not even to the person who set
    // it. `null` here is the whole contract: the panel shows "已设置" and the
    // only way to change it is to type a new one.
    value: r.is_secret ? null : (r.value ?? ""),
    updatedAt: appIso(r.updated_at)!,
  };
}

function mapAppCronRunRow(r: any) {
  return {
    id: r.id,
    jobId: r.job_id,
    startedAt: appIso(r.started_at)!,
    finishedAt: appIso(r.finished_at),
    status: r.status,
    responseStatus: r.response_status ?? null,
    durationMs: r.duration_ms ?? null,
    error: r.error ?? null,
  };
}

/**
 * Turn a driver error into an ApiError without letting the query or the row
 * values escape.
 *
 * Postgres error objects carry `query`, `parameters`, and frequently a fragment
 * of the offending value in `detail`. Rethrowing one as-is puts the user's
 * business data into an HTTP body and, worse, into whatever logs the error.
 */
const APP_DATA_CONSTRAINT_ERRORS: Record<string, { status: number; code: string; message: string }> = {
  "23505": { status: 409, code: "duplicate_key", message: "a row with this unique value already exists" },
  "23502": { status: 400, code: "not_null_violation", message: "a required column was left empty" },
  "23503": { status: 409, code: "foreign_key_violation", message: "the row refers to a row that does not exist, or is still referred to" },
  "23514": { status: 400, code: "check_violation", message: "a value breaks one of the table's check constraints" },
};

async function runAppData<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    if (e instanceof ApiError) throw e;
    const { sqlstate } = describeDbError(e);
    if (sqlstate === "57014") {
      throw new ApiError(504, "query_timeout", "the query took too long and was cancelled");
    }
    // 22P02 invalid_text_representation: the filter value cannot be coerced to
    // the column's type ("abc" against an integer column). That is the caller's
    // input being wrong, not the database failing.
    if (sqlstate === "22P02" || sqlstate === "22007") {
      throw new ApiError(400, "invalid_filter_value", "a value does not match the column's type");
    }
    // Constraint violations on a write are the row being wrong, not the
    // database failing — and the user can fix them. Named by SQLSTATE only:
    // the driver's message and detail carry the offending value.
    const constraint = APP_DATA_CONSTRAINT_ERRORS[sqlstate ?? ""];
    if (constraint) throw new ApiError(constraint.status, constraint.code, constraint.message);
    console.warn(`[apps] app data query failed (sqlstate ${sqlstate ?? "unknown"})`);
    throw new ApiError(502, "app_data_query_failed", `the app database rejected the query${sqlstate ? ` (${sqlstate})` : ""}`);
  }
}

// Workbench errors traverse the HTTP adapter and operational logs. Even an
// ApiError from the engine must use a fixed message and omit its cause/details.
const APP_SQL_ERRORS = {
  app_data_query_failed: [502, "the app database rejected the operation"],
  app_data_unavailable: [503, "the app database is not configured"],
  app_database_not_provisioned: [409, "the app database is not provisioned"],
  app_sql_unavailable: [503, "the SQL workbench is not configured for this app"],
  app_sql_busy: [409, "the SQL workbench is busy"],
  sql_rejected: [400, "this SQL is outside the supported read-only syntax"],
  query_rejected: [422, "the app database could not run this query"],
  query_result_too_large: [422, "the query result exceeds the workbench size limit"],
  query_cancelled: [409, "the query was cancelled"],
  query_timeout: [504, "the query exceeded the time limit"],
  operation_not_running: [404, "the operation is not running"],
  table_not_found: [404, "no such table in this app"],
} as const;

function safeAppSqlError(error: unknown): ApiError {
  const knownCode = error instanceof ApiError && typeof error.code === "string"
    && Object.hasOwn(APP_SQL_ERRORS, error.code);
  const timeout = describeDbError(error).sqlstate === "57014";
  const code = knownCode ? error.code as keyof typeof APP_SQL_ERRORS
    : timeout ? "query_timeout" : "app_data_query_failed";
  const [statusCode, message] = APP_SQL_ERRORS[code];
  return new ApiError(statusCode, code, message);
}

async function runAuditedAppSql<T>(
  callerUserId: string,
  appId: string,
  operation: "query" | "estimate" | "cancel" | "table_details",
  execute: () => Promise<T>,
  resultCounts?: (result: T) => { rowCount: number; truncated: boolean } | undefined,
): Promise<T> {
  const started = performance.now();
  const audit = (status: string, counts?: { rowCount: number; truncated: boolean }) => {
    console.info("[app-sql] audit", {
      callerUserId, appId, operation, status, elapsedMs: Math.round(performance.now() - started), ...counts,
    });
  };
  try {
    const result = await execute();
    audit(operation === "cancel" ? "requested" : "ok", resultCounts?.(result));
    return result;
  } catch (error) {
    const safe = safeAppSqlError(error);
    audit(safe.code);
    throw safe;
  }
}

/**
 * Bounds for a log read, applied here rather than trusted from the caller.
 *
 * The window is capped at the retention period: asking for more is not an
 * error, it is a window that is mostly empty, and clamping says so by
 * returning what exists. The row cap is what keeps one call from returning
 * more text than its caller can hold.
 */
export const APP_LOGS_MAX_MINUTES = 7 * 24 * 60;
export const APP_LOGS_MAX_ROWS = 200;

function parseLogMinutes(raw: unknown): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 30;
  return Math.min(n, APP_LOGS_MAX_MINUTES);
}

function parseLogLimit(raw: unknown): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 100;
  return Math.min(n, APP_LOGS_MAX_ROWS);
}

function parseLogKind(raw: unknown): AppLogKind {
  return raw === "request" || raw === "all" ? raw : "app";
}

function parseLogText(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

const APP_DATA_FILTER_OPS: readonly FilterOp[] = ["eq", "contains", "isNull", "notNull"];

/** `filterColumn` + `filterOp` (+ `filterValue`), or nothing. */
function parseAppDataFilter(query: any): { column: string; op: FilterOp; value?: unknown } | null {
  const column = query?.filterColumn;
  if (typeof column !== "string" || !column) return null;
  const op = query?.filterOp;
  if (!APP_DATA_FILTER_OPS.includes(op)) {
    throw new ApiError(400, "validation_failed", `filterOp must be one of ${APP_DATA_FILTER_OPS.join(", ")}`);
  }
  return { column, op, value: query?.filterValue };
}

function assertNoUnexpectedOriginEntries(summary: { driftFields: string[] }): void {
  const fields = summary.driftFields.filter(field => field === "extraHttpTriggers" || field === "customDomainAliases");
  if (fields.length) throw new ApiError(409, "origin_security_drift", `origin security drift: ${fields.join(", ")}`);
}


type AppOrgCatalog = {
  organization: { id: string; name: string } | null;
  roles: Array<{ id: string; code: string; name: string; status: string; is_system?: boolean; sort?: number }>;
};

/**
 * The app's org and its role catalog, for a caller who sees the app (#2404).
 *
 * Read through `amux.app_org_catalog`, which is gated on the app itself
 * (`caller_apps()`), not on the RLS of `public.orgs` / `public.roles`: on
 * Belayo those tables carry saas-mono's admin-only policies, so a non-admin
 * caller (an agent) read no org and an empty catalog. Before migration
 * 20261213170000 the function does not exist and the caller-scoped reads are
 * used as before.
 */
async function readAppOrgCatalog(supabase: any, appId: string, orgId: string): Promise<AppOrgCatalog> {
  const { data, error } = await supabase.rpc("app_org_catalog", { p_app_id: appId });
  if (!error) {
    if (data == null) throw new ApiError(404, "not_found", "app not found");
    return {
      organization: data.organization ?? null,
      roles: Array.isArray(data.roles) ? data.roles : [],
    };
  }
  if (error.code !== "PGRST202" && error.code !== "42883") throw error;
  const publicClient = typeof supabase?.schema === "function" ? supabase.schema("public") : supabase;
  const { data: catalog, error: catalogError } = await publicClient
    .from("roles").select("id, code, name, status, is_system, sort")
    .eq("org_id", orgId).order("sort", { ascending: true });
  if (catalogError) throw catalogError;
  const { data: org, error: orgError } = await publicClient
    .from("orgs").select("id, name").eq("id", orgId).maybeSingle();
  if (orgError) throw orgError;
  return { organization: org ? { id: org.id, name: org.name } : null, roles: catalog ?? [] };
}

// Allow only ordinary repository coordinates. Never return userinfo,
// provider tokens, signed queries, fragments or remote-helper expressions.
function checkoutRemote(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || /[\s?#\\%]/.test(raw)) return null;
  if (/(?:^|[:/])\.{1,2}(?:\/|$)/.test(raw)) return null;
  if (/^git@[a-zA-Z0-9.-]+:[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*$/.test(raw)) return raw;
  try {
    const url = new URL(raw);
    if (!["https:", "ssh:"].includes(url.protocol) || url.password ||
        (url.username && !(url.protocol === "ssh:" && url.username === "git")) ||
        url.href !== raw || !/^\/[\w.-]+(?:\/[\w.-]+)+$/.test(url.pathname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function makeAppsRepo(host: any) {
  const {
    supabase, serviceRoleClient, getCurrentUser, forge, appView,
    startDeploy, finalizeDeploy, deployUnavailableReason, gotrue, gotrueUnavailableReason,
    appData, appDataUnavailableReason, appStorage, appStorageUnavailableReason, appLogs, appLogsUnavailableReason,
    appFcObservability, appLogDestination,
    readRuntimeCatalog, appFunctionExists, readAppFunction, validateAppOrigin, readAppOriginSecurity,
    applyKeysetCursor, appEnvSecretKind, tenant: tenantFactory, appPlatformFor,
  } = host;

  // ── Infra profiles (app-platform/infra.ts) ─────────────────────────────
  // The flat deps above are the default profile's. An app whose
  // `infra_profile` names another cloud account is served entirely by that
  // account's deps: its deploys, data, files, logs and origin checks.
  const defaultPlatform = {
    startDeploy, finalizeDeploy, deployUnavailableReason,
    appData, appDataUnavailableReason, appStorage, appStorageUnavailableReason, appLogs, appLogsUnavailableReason,
    appFcObservability, appLogDestination,
  };
  function platformFor(app: { infra_profile?: string | null } | null | undefined): typeof defaultPlatform {
    const profile = normalizeInfraProfile(app?.infra_profile);
    if (!profile) return defaultPlatform;
    if (appPlatformFor) return appPlatformFor(profile);
    const reason = `infra profile ${JSON.stringify(profile)} is not available here`;
    return {
      deployUnavailableReason: reason, appDataUnavailableReason: reason,
      appStorageUnavailableReason: reason, appLogsUnavailableReason: reason,
    } as typeof defaultPlatform;
  }
  async function appLogTargetRow(appId: string) {
    const { data, error } = await supabase
      .from("apps")
      .select("id, infra_profile, slug, app_code, function_naming_mode, type, fc_status, fc_endpoint, fc_function_name")
      .eq("id", appId)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  function logFunctionName(app: any) {
    validateAllocatedAppIdentity(app);
    const target = appFunctionTargetFromRow(app);
    appDeploymentOriginHost(target, app.fc_endpoint, envFor(app));
    return resolveAppFunctionName({ ...target, fcFunctionName: app.fc_function_name, legacyFallback: "uuid" });
  }

  /** The app's infra environment — its route domain and region — for origin checks. */
  function envFor(app: { infra_profile?: string | null } | null | undefined): NodeJS.ProcessEnv {
    try {
      return infraEnv(app?.infra_profile);
    } catch (e) {
      if (e instanceof InfraProfileError) throw new ApiError(503, "infra_profile_unavailable", e.message);
      throw e;
    }
  }
  /**
   * An app's first deploy lands in its org's infra profile. Only an app with
   * no cloud resources anywhere is placed: once a function exists, the column
   * says where, and only an explicit relocation moves it.
   */
  async function placeFirstDeploy(app: { id: string; copy_infra_pinned?: boolean; org_id?: string | null; infra_profile?: string | null; fc_function_name?: string | null; fc_endpoint?: string | null }) {
    if (app.copy_infra_pinned || app.fc_function_name || app.fc_endpoint || normalizeInfraProfile(app.infra_profile)) return;
    const profile = orgInfraProfile(app.org_id);
    if (!profile) return;
    envFor({ infra_profile: profile });
    const admin = await serviceRoleClient("place an app's first deploy in its org's infra profile");
    const { data, error } = await admin.from("apps").update({ infra_profile: profile })
      .eq("id", app.id).is("infra_profile", null).is("fc_function_name", null).is("fc_endpoint", null)
      .select("id").maybeSingle();
    if (error) throw error;
    if (data) app.infra_profile = profile;
  }

  /** The caller's account id; 401 without one. */
  async function currentUserId(): Promise<string> {
    const { data: userData, error: userErr } = await getCurrentUser();
    if (userErr) throw userErr;
    const userId = userData?.user?.id;
    if (!userId) throw new ApiError(401, "unauthorized", "no authenticated user");
    return userId;
  }

  /**
   * Rows with where their code lives attached — `git_remote_url` /
   * `git_auth_kind`, the `AppRepoRow` fields — from the forge's record, read
   * with `client` (the caller's by default: these are rows it just read). The
   * repo is not on the app row (P3.3).
   */
  async function withRepos<T extends { id: string }>(rows: T[], client: any = supabase): Promise<T[]> {
    if (rows.length === 0) return rows;
    const repos = await forge.repos(client, rows.map((r) => r.id));
    return rows.map((r) => {
      const repo = repos.get(r.id);
      return { ...r, git_remote_url: repo?.remoteUrl ?? null, git_auth_kind: repo?.authKind ?? null };
    });
  }
  async function withRepo<T extends { id: string }>(row: T, client?: any): Promise<T> {
    return (await withRepos([row], client))[0];
  }

  /** amux.caller_app_access, which this code cannot run without (P2.2). */
  async function callerAccess(appId: string) {
    const access = await callCallerAppAccess(supabase, appId);
    if (access === undefined) {
      throw new ApiError(503, "app_platform_schema_missing",
        "the database is missing amux.caller_app_access (migration 20261126100000)");
    }
    return access;
  }

  /**
   * The bytes to judge a quota against, re-measuring when the stored number is
   * too old to trust.
   *
   * The design called for a periodic sweep. This is that, minus the scheduler:
   * measurement happens at the two moments it actually decides something - a
   * signed upload and an STS mint - and at most once per staleness window per
   * app. A cron would have had to exist, be wired on both deploy targets, and
   * still leave the gap between its last run and this request; this closes the
   * gap and needs no infrastructure. When no quota is in force there is nothing
   * to decide, so nothing is measured.
   */
  const USAGE_STALE_MS = 15 * 60 * 1000;
  async function usageForQuotaDecision(app, ops, quotaBytes, resources?: ResourceTarget, persist?: (patch: Record<string, unknown>) => Promise<void>) {
    if (quotaBytes == null || quotaBytes <= 0) return app.storage_bytes ?? null;
    const countedAt = app.storage_counted_at ? Date.parse(app.storage_counted_at) : NaN;
    if (Number.isFinite(countedAt) && Date.now() - countedAt < USAGE_STALE_MS) {
      return app.storage_bytes ?? null;
    }
    const usage = await ops.measure(ops.bucketFor(app), appFilesPrefix(app.id, resources));
    if (persist) {
      await persist({ storage_bytes: usage.bytes, storage_counted_at: new Date().toISOString() });
      return usage.bytes;
    }
    const admin = await serviceRoleClient("record app storage usage");
    await admin
      .from("apps")
      .update({ storage_bytes: usage.bytes, storage_counted_at: new Date().toISOString() })
      .eq("id", app.id);
    return usage.bytes;
  }

  /**
   * Use the verified storage token, minting only in compatibility mode.
   *
   * Returns undefined (rather than throwing) when the deployment has no apps
   * storage profile or no public Cloud API URL: file storage is optional, and a
   * deployment without it must still be able to deploy apps.
   */
  async function buildStorageEnvForFinalize(app, signal?: AbortSignal, resources?: ResourceTarget, scoped?: Record<string, string>) {
    const { appStorage } = platformFor(app);
    if (!appStorage) return undefined;
    const cloudApiUrl = readAppsCloudApiUrl();
    if (!cloudApiUrl) return undefined;
    const token = scoped ? scoped.TEAMCLU_STORAGE_TOKEN : randomBytes(32).toString("base64url");
    if (!scoped) {
      const admin = await serviceRoleClient("seal app storage token");
      signal?.throwIfAborted();
      await putAppSecretSupabase(admin, app.id, APP_STORAGE_TOKEN_KIND, token);
    }
    return buildAppStorageEnv({
      appEnvironmentId: scoped ? resources?.environmentId : undefined,
      appId: app.id,
      token,
      bucket: appStorage.bucketFor(app),
      prefix: appFilesPrefix(app.id, resources),
      region: appStorage.region,
      endpoint: appStorage.endpoint,
      cloudApiUrl,
    });
  }

  /**
   * Action callbacks require a public URL. Only the legacy writer may
   * omit the token on a sealing failure (spec 2026-11-29 §11).
   */
  async function buildActionEnvForFinalize(app, signal?: AbortSignal, scoped?: Record<string, string>, appEnvironmentId?: string) {
    const cloudApiUrl = readAppsCloudApiUrl();
    if (scoped) return cloudApiUrl ? buildAppActionEnv({ appId: app.id, appEnvironmentId, token: scoped.TEAMCLU_ACTION_TOKEN, cloudApiUrl }) : undefined;
    if (!cloudApiUrl || !readAppSecretsEncryptionKey()) return undefined;
    try {
      const token = randomBytes(32).toString("base64url");
      const admin = await serviceRoleClient("seal app action token");
      signal?.throwIfAborted();
      await putAppSecretSupabase(admin, app.id, APP_ACTION_TOKEN_KIND, token);
      return buildAppActionEnv({ appId: app.id, token, cloudApiUrl });
    } catch (err) {
      signal?.throwIfAborted();
      console.warn("[apps] could not seal the app action token; this deploy gets no server-action env", {
        appId: app.id,
        error: String(err instanceof Error ? err.message : err),
      });
      return undefined;
    }
  }

  /** Move the app into "env changed since the last deploy". */
  async function touchAppEnv(admin: any, appId: string, at: string): Promise<void> {
    const { error } = await admin
      .from("apps")
      .update({ env_updated_at: at, updated_at: at })
      .eq("id", appId);
    if (error) throw error;
  }

  /**
   * The operator's own variables, decrypted, for baking into the function.
   *
   * The CALLER's client, not the service role: finalize has already established
   * that this caller is `admin` on the app, and the RLS select policy admits
   * them. Escalating would make every deploy depend on a service-role key being
   * configured, which is how an app with no env vars at all would stop being
   * deployable on a deployment that never needed one.
   *
   * Reading `ciphertext` here is safe for the same reason the table's comment
   * gives: the sealing key lives in FC's environment, never in the database, so
   * the ciphertext is not the secret.
   *
   * B1 rejects unreadable secrets. For legacy deployments only, an unreadable secret is skipped. The
   * encryption key changing (or a row written under an older one) must not make
   * every deploy of the app fail; the app then runs without that variable,
   * which the operator can see and fix, instead of not running at all.
   */
  async function buildUserEnvForFinalize(appId: string, scopedRows?: any[], resources?: ResourceTarget): Promise<Record<string, string>> {
    const { data, error } = scopedRows ? { data: scopedRows, error: null } : await supabase
      .from("app_env_vars")
      .select("key, is_secret, value, ciphertext")
      .eq("app_id", appId);
    if (error) throw error;
    const out: Record<string, string> = {};
    for (const row of data ?? []) {
      if (scopedRows) parseEnvKey(row.key);
      if (!row.is_secret) {
        if (typeof row.value === "string") out[row.key] = row.value;
        continue;
      }
      try {
        if (scopedRows && row.ciphertext.startsWith("v2:")) {
          out[row.key] = openAppSecret(variableScope(appId, resources!.environmentId, row.key), row.ciphertext.slice(3));
        } else {
          // A1's copied ciphertext is valid only on the fixed initial mapping.
          if (scopedRows && !resources?.initial) environmentUnavailable();
          out[row.key] = openAppSecret(appEnvSecretKind(row.key), row.ciphertext);
        }
      } catch (e) {
        if (scopedRows) throw new ApiError(503, "app_secrets_unavailable", "Cannot open environment variable");
        console.warn(`[apps] skipping env secret ${row.key}: ${e}`);
      }
    }
    return out;
  }

  // The expansion adds all three columns together. Only PostgreSQL's exact
  // undefined-column response to this projection proves an old schema.
  async function environmentSummaries(ids: string[], client = supabase): Promise<Map<string, AppEnvironmentSummary>> {
    const summaries = new Map<string, AppEnvironmentSummary>();
    if (!ids.length) return summaries;
    const { data, error } = await client.from("apps").select(APP_ENVIRONMENT_COLUMNS).in("id", ids);
    if (error?.code === "42703" && error.message === "column apps.default_environment_id does not exist") {
      return summaries;
    }
    if (error || !Array.isArray(data)) environmentUnavailable();
    for (const row of data) {
      const { id, default_environment_id, default_work_environment_id, multi_environment_enabled_at } = row;
      if ([default_environment_id, default_work_environment_id, multi_environment_enabled_at]
        .some(value => value !== null && typeof value !== "string")) environmentUnavailable();
      summaries.set(id, { defaultEnvironmentId: default_environment_id,
        defaultWorkEnvironmentId: default_work_environment_id, multiEnvironmentEnabledAt: multi_environment_enabled_at });
    }
    if (ids.some(id => !summaries.has(id))) environmentUnavailable();
    return summaries;
  }

  // Call only AFTER this operation's existing visibility and level checks.
  // Read identities with caller RLS before consulting the service-only mapping.
  async function resolveAuthorizedTarget(
    rawAppId: string, requestedId: string | null, operation: "detail" | "write",
    scopedUser?: string,
  ): Promise<{ target: Target; summary?: AppEnvironmentSummary; ops?: EnvironmentOperations }> {
    // PostgreSQL returns lowercase UUIDs even for uppercase path parameters.
    const appId = rawAppId.toLowerCase();
    const summary = (await environmentSummaries([appId])).get(appId);
    const authorizedIds = new Set<string>();
    const input = { appId, requestedId, operation, authorizedIds, enabledAt: summary?.multiEnvironmentEnabledAt ?? null };
    if (!summary) {
      return { target: resolveTarget({ ...input, phase: "legacy", initialId: null }) };
    }
    const { data, error } = await supabase.from("app_environments").select("app_id, id").eq("app_id", appId);
    if (error || !Array.isArray(data)) environmentUnavailable();
    for (const row of data) {
      if (row.app_id !== appId || !row.id) environmentUnavailable();
      authorizedIds.add(row.id);
    }
    if (requestedId !== null && !authorizedIds.has(requestedId)) {
      throw new ApiError(404, "not_found", "app environment not found");
    }
    const admin = await serviceRoleClient("read fixed app environment mapping");
    const { data: mapping, error: failure } = await admin.from("app_environment_migrations")
      .select("app_id, initial_environment_id, phase").eq("app_id", appId).maybeSingle();
    if (failure || (mapping && (mapping.app_id !== appId || !mapping.initial_environment_id || !mapping.phase))) {
      environmentUnavailable();
    }
    if (!mapping && (authorizedIds.size || summary.defaultEnvironmentId || summary.defaultWorkEnvironmentId)) {
      environmentUnavailable();
    }
    const target = resolveTarget({ ...input, phase: mapping ? mapping.phase : "legacy",
      initialId: mapping ? mapping.initial_environment_id : null });
    // A1 adapters still use app-wide resources and permissions. Never route
    // a secondary ID or an overridden environment through those adapters.
    if (input.enabledAt !== null) {
      if (scopedUser !== undefined) {
        return { target, ops: environmentOperations(admin, scopedUser, target) };
      }
      if (target.environmentId !== mapping?.initial_environment_id) environmentUnavailable();
      const permissions = await admin.from("app_environment_permissions").select("app_environment_id")
        .eq("app_id", appId).eq("app_environment_id", target.environmentId).limit(1);
      if (permissions.error || !Array.isArray(permissions.data)) environmentUnavailable();
      if (permissions.data.length) throw new ApiError(403, "forbidden", "Environment-scoped operation required");
      for (const key of ["defaultEnvironmentId", "defaultWorkEnvironmentId"] as const) {
        const id = summary[key];
        if (id && !authorizedIds.has(id)) delete summary[key];
      }
    }
    return { target, summary };
  }

  // Project only public addresses. Query the service-only mapping for rows the
  // caller can already see through environment RLS, never for org-only grants.
  async function hydrateEntryCodes(rows: any[], includeHosted = false) {
    const selectable = new Set<string>();
    const needsCode = (row: any) => row.function_naming_mode === "environment_code" && !row.environment_code;
    const candidates = rows.filter(row => needsCode(row) || (includeHosted && forge.hostsRepo(row)));
    if (!candidates.length) return selectable;
    const visible = await chunkedIn(candidates.map(row => row.id), async ids => {
      const { data, error } = await supabase.from("app_environments")
        .select("app_id, id, code, lifecycle").in("app_id", ids);
      if (error || !Array.isArray(data)) environmentUnavailable();
      return data;
    });
    if (!visible.length) return selectable;
    const admin = await serviceRoleClient("read visible initial app addresses");
    const mappings = await chunkedIn([...new Set(visible.map(e => e.app_id))], async ids => {
      const { data, error } = await admin.from("app_environment_migrations")
        .select("app_id, initial_environment_id, phase").in("app_id", ids);
      if (error || !Array.isArray(data)) environmentUnavailable();
      return data;
    });
    for (const row of candidates) {
      const mapping = mappings.find(m => m.app_id === row.id);
      if (!mapping) continue;
      const initial = visible.find(e => e.app_id === row.id && e.id === mapping.initial_environment_id);
      if (includeHosted && mapping.phase === "active" && initial?.lifecycle === "active" && forge.hostsRepo(row))
        selectable.add(row.id);
      if (!needsCode(row)) continue;
      row.environment_code = entryBinding({ ...row, app_environment_migrations: { ...mapping, app_environments: initial } }).environmentCode;
    }
    return selectable;
  }

  // The RLS visibility and operation-specific permission gates must precede this lookup.
  // A newer LATEST can differ from the serving version after a rollback.
  // Resolve the target from the sticky trigger binding even after withdrawal.
  async function readServingFunction(r: ResourceTarget | undefined, app: any, region: string) {
    const trigger = r?.bindings.find(b => b.purpose === "trigger");
    if (!r || trigger?.evidence?.version !== "stable") return readAppFunction(app.fc_function_name, region, app.infra_profile);
    const versionId = trigger.evidence.stableVersionId;
    const compute = resolveAppPlatform(r.infraProfile).platform?.compute;
    const versions = compute?.fcVersions?.();
    if (!versionId || !versions?.readServing || !r.functionId || !r.currentDeploymentId ||
        !usesPrivateFcOrigin() || region !== r.region) environmentUnavailable();
    const target = { appId: r.appId, environmentId: r.environmentId, functionName: r.functionName,
      functionId: r.functionId, accountId: r.account, region };
    const origin = { ...appFunctionTargetFromRow(app), appId: r.appId, slug: app.slug,
      ...(r.initial === false && { originEnvironmentId: r.environmentId }) };
    const ref = { target, versionId };
    const managed = compute.ops({ originAuth: readAppsOriginAuthConfig(envFor(app)),
      fcEntry: { mode: "stable", ref, origin, triggerId: trigger.external_id, endpoint: app.fc_endpoint,
        minInstances: app.start_spec?.alwaysOn === true ? 1 : 0 } });
    if (await managed.readPrivateOrigin(r.functionName, origin) !== app.fc_endpoint) environmentUnavailable();
    return versions.readServing(ref);
  }

  async function hydrateResources(app: any, target: Target, deploymentId: string | null = null, owner?: OperationFence, client?: any) {
    if (target.mode === "legacy") {
      if (app.function_naming_mode === "environment_code") environmentUnavailable();
      return undefined;
    }
    const admin = client ?? await serviceRoleClient("verify initial app resource bindings");
    const resources = owner
      ? await resolveRuntimeTarget(target, owner, deploymentId, admin, process.env, app)
      : await resourceTarget(target, deploymentId, admin, process.env, app);
    app.environment_code = resources.environmentCode;
    if (resources.initial === false) app.origin_environment_id = resources.environmentId;
    return resources;
  }

  // Explicit pilot builds retain A1's fixed initial target and app admin
  // gate. Never infer this protocol from a missing release or failed call.
  async function pilotDeployment(input: DeploySource, target: Target, ops: EnvironmentOperations | undefined,
    requestedId: string | null, attempt?: string | null) {
    if (input.deploymentKind === undefined && (ops || !input.sourcePin)) return false;
    if (input.deploymentKind !== "pilot" || ops || !requestedId || target.environmentId !== requestedId ||
        target.mode !== "active" || !input.sourcePin ||
        (attempt !== undefined && (!attempt || input.attemptId !== attempt))) {
      throw new ApiError(409, "preflight_mismatch", "Deployment mode, target or attempt changed");
    }
    const admin = await serviceRoleClient("verify pilot deployment policy");
    const { data, error } = await admin.from("app_environments").select("protected,frozen,lifecycle")
      .eq("id", requestedId).eq("app_id", target.appId).maybeSingle();
    if (error || !data) environmentUnavailable();
    if (data.protected !== false || data.frozen !== false || data.lifecycle !== "active") {
      throw new ApiError(409, "app_environment_conflict", "Pilot environment does not permit deployment");
    }
    return true;
  }

  async function expiredPilotReservation(app: any, environmentId: string) {
    const now = Date.now();
    if (!app.deploy_attempt_id || !app.deploy_token || app.deploy_started_at != null ||
        ![null, "not_deployed", "live", "uninstalled", "deploy_error"].includes(app.fc_status) ||
        !isElapsedAppPreflight(app.deploy_token, app.id, now)) return false;
    // A1 may have consumed the reservation but not published awaiting_build
    // yet. Only the matching, still-reserved lease permits a fresh attempt.
    const admin = await serviceRoleClient("verify pilot preflight expiry");
    const { data, error } = await admin.from("app_lifecycle_operations")
      .select("token,reserved,in_flight,lease_until").eq("app_id", app.id).eq("environment_id", environmentId)
      .eq("attempt_id", app.deploy_attempt_id).eq("kind", "deploy").eq("status", "pending").maybeSingle();
    return !error && data?.token === app.deploy_token && data.reserved === true &&
      data.in_flight === false && Date.parse(data.lease_until) <= now;
  }

  async function releaseStatus(user: string, appId: string, environmentId: string) {
    return lifecycleRpc(await serviceRoleClient("verify deployment receipt"), "environment_release_status", {
      p_user: user, p_app: appId, p_environment: environmentId,
    });
  }

  async function pinStorage(app: any, r: ResourceTarget, purpose: "storage" | "artifact", operationId: string | null, client?: any) {
    const ops: AppStorageOps = platformFor(app).appStorage;
    if (!ops?.verifyBucket) environmentUnavailable();
    const bucket = purpose === "storage" ? r.fileBucket : r.artifactBucket;
    if (purpose === "storage" && ops.bucketFor(app) !== bucket) environmentUnavailable();
    const prefix = purpose === "storage" ? r.filePrefix : r.artifactPrefix;
    await ops.verifyBucket(r, purpose).catch(() => environmentUnavailable());
    const admin = client ?? await serviceRoleClient("reserve initial environment storage");
    const { error } = await admin.rpc("reserve_environment_storage", {
      p_app: r.appId, p_environment: r.environmentId, p_generation: r.generation, p_op: operationId,
      p_pin: { purpose, bucket, prefix, account: r.account, region: r.region, profile: r.infraProfile },
    });
    if (error) environmentUnavailable();
  }

  function verifyDeployLogs(resources: ResourceTarget | undefined, app: any) {
    const log = resources?.bindings.find(b => b.purpose === "log");
    if (log) checkedLogDestination(log.external_id, platformFor(app).appLogDestination);
  }

  async function verifyLogDestination(resources: ResourceTarget | undefined, app: any) {
    if (!resources) return;
    const log = resources.bindings.find(b => b.purpose === "log");
    const dest = platformFor(app).appLogDestination;
    if (!app.fc_function_name || !log || !dest || log.external_id !== dest.project + "/" + dest.logstore) {
      environmentUnavailable();
    }
    if (resources.functionId) {
      const current = functionBinding(resources, await readAppFunction(resources.functionName, resources.region, resources.infraProfile)
        .catch(() => environmentUnavailable()));
      if (current.log && current.log !== log.external_id) environmentUnavailable();
    } else {
      // Retained SLS records are readable only while the reserved name is vacant.
      try {
        await readAppFunction(resources.functionName, resources.region, resources.infraProfile);
      } catch (error) {
        if ((error as { code?: string })?.code === "FunctionNotFound") return;
      }
      environmentUnavailable();
    }
  }

  async function canDirectDeploy(userId: string, appId: string, environmentId: string) {
    if (!userId || !environmentId) return false;
    const db = await serviceRoleClient("verify direct deployment policy");
    const { data, error } = await db.rpc("can_direct_deploy", {
      p_user: userId, p_app: appId, p_environment: environmentId,
    });
    return !error && data === true;
  }

  async function serviceAccess(app: any, id: string | null, permission: { level: AppPermissionLevel; callerUserId: string },
    level: AppPermissionLevel, write = false) {
    const { target, ops } = await resolveAuthorizedTarget(app.id, id, write ? "write" : "detail", permission.callerUserId);
    if (!ops) return { target, level: permission.level, resources: undefined, persist: undefined, authRevision: undefined };
    const caller = { db: await serviceRoleClient("verify environment services"), userId: permission.callerUserId };
    const scope = await requireServiceScope(caller, target, level, app);
    return { ...scope, target, persist: async (patch: Record<string, unknown>) => {
      await requireServiceScope(caller, target, level, app, patch);
    } };
  }

  async function cronListFilter(app: { id: string }, id: string | null,
    permission: { level: AppPermissionLevel; callerUserId: string }) {
    const scope = await serviceAccess(app, id, permission, "read");
    const selected = scope.target.environmentId;
    const multi = !!scope.resources;
    // A1 may still have pre-migration rows while configuration is frozen.
    // Even if a second environment appears mid-read, never include its rows.
    return (query: any) => selected && !multi
      ? query.or(`environment_id.eq.${selected},environment_id.is.null`)
      : restrictJob(query, selected);
  }

  function restrictJob(query: any, id?: string | null) {
    return id ? query.eq("environment_id", id) : query;
  }

  async function currentFcEnvironment(admin: any, r: ResourceTarget, runtime: Record<string, any>,
    variables: unknown[] | undefined, loginMode: string) {
    if (!Array.isArray(variables) || !runtime.start_spec?.port || runtime.id !== r.appId) environmentUnavailable();
    const { appId, environmentId } = r;
    const env = envFor(runtime);
    const origin = { appId, slug: runtime.slug, appCode: runtime.app_code, functionNamingMode: r.functionNamingMode,
      environmentCode: r.environmentCode, ...(r.initial === false && { originEnvironmentId: environmentId }) };
    // Rebuild desired variables from current drafts and A2. No create,
    // rotation or fallback to the historical function's variable map.
    const value = async (kind: string) => (await readEvidenceCredential(admin, { appId, appEnvironmentId: environmentId, kind }, env)).value;
    const callbacks = !!readAppsCloudApiUrl();
    const scoped = {
      TEAMCLU_ACTION_TOKEN: callbacks ? await value(APP_ACTION_TOKEN_KIND) : "",
      TEAMCLU_STORAGE_TOKEN: callbacks && platformFor(runtime).appStorage ? await value(APP_STORAGE_TOKEN_KIND) : "",
    };
    const storage = await buildStorageEnvForFinalize(runtime, undefined, r, scoped);
    const action = await buildActionEnvForFinalize(runtime, undefined, scoped, environmentId);
    const database = needsDatabase(runtime.type) ? r.databasePin : null;
    let databaseUrl: string | undefined;
    if (needsDatabase(runtime.type)) {
      const url = readAppsAdminUrl(env);
      if (!database || !url || !r.bindings.some(b => b.purpose === "database") ||
          !r.bindings.some(b => b.purpose === "schema") || r.bindings.filter(b => b.purpose === "role").length !== 2)
        environmentUnavailable();
      const login = appConnectionString(withDatabaseName(url, r.database), r.role, r.schema, await value("database_password"));
      databaseUrl = resolveAppConnectionString(login, url, readAppsAppUrl(env), env);
    }
    const desired = effectiveRuntimeEnv({}, {
      ...origin, appType: runtime.type, fcFunctionName: r.functionName, ossObjectName: "", deploymentEnvironmentId: environmentId,
      declaration: { start: runtime.start_spec, build: { kind: runtime.runtime, output: "" } },
      userEnv: await buildUserEnvForFinalize(appId, variables, r),
      platformAuthEnv: !r.initial || loginMode === "platform"
        ? buildPlatformAuthEnv({ ...origin, usesAppCodeDomain: runtime.uses_app_code_domain }) : undefined,
      storageEnv: { ...storage, ...action }, cronSigningEnv: { [APP_CRON_SIGNING_KEY_ENV]: await value(APP_CRON_SIGNING_KEY_KIND) },
    }, databaseUrl);
    return { desired, database };
  }

  const deploymentPolicy = (existing: any, resources: ResourceTarget, usesAppCodeDomain: boolean) => fcGatewayPolicy({
    id: existing.id, environmentId: resources.environmentId, environmentCode: resources.environmentCode,
    initialEnvironmentId: resources.initial ? resources.environmentId : undefined,
    slug: existing.slug, orgId: existing.org_id, appCode: existing.app_code, usesAppCodeDomain,
    functionNamingMode: resources.functionNamingMode, authMode: existing.auth_mode ?? "none",
    authAudience: existing.auth_audience, authScope: existing.auth_scope, authRules: existing.auth_rules,
    customDomain: existing.custom_domain, customDomainVerifiedAt: existing.custom_domain_verified_at,
  }, envFor(existing));

  function fcClaim(existing: any, resources: ResourceTarget, usesAppCodeDomain: boolean,
    declaration: ReturnType<typeof parseAppDeployDeclaration>, release: PromotionApplyInput["release"],
    requestHash: string, revision: string, gitCommitSha: string | null) {
    const policy = { ...deploymentPolicy(existing, resources, usesAppCodeDomain),
      minInstances: declaration.start.alwaysOn ? 1 as const : 0 as const };
    return {
      requestHash, revision, gitCommitSha, releaseId: release.releaseId, artifact: release.archiveEvidence, policy,
      target: { appId: resources.appId, environmentId: resources.environmentId, functionId: resources.functionId,
        functionName: resources.functionName, accountId: resources.account, region: resources.region },
    };
  }

  async function reserveDeployResources(existing: any, resources: ResourceTarget,
    fence: Parameters<typeof assertFence>[0], lifecycleAdmin: any, promotion = false) {
    const cloud = platformFor(existing);
    const { error } = await lifecycleAdmin.rpc("reserve_environment_function", {
      p_op: fence.operationId, p_generation: fence.generation, p_account: resources.account,
      p_region: resources.region, p_name: resources.functionName, p_profile: resources.infraProfile,
    });
    if (error?.message === "conflicting_function_binding") {
      throw new ApiError(409, "function_binding_conflict", "The function address cannot be reserved");
    }
    if (error) environmentUnavailable();
    if (resources.artifactKey) {
      if (!promotion && !resources.bindings.some(b => b.purpose === "artifact")) environmentUnavailable();
      await pinStorage(existing, resources, "artifact", fence.operationId, lifecycleAdmin);
    }
    if (cloud.appStorage && readAppsCloudApiUrl()) {
      await pinStorage(existing, resources, "storage", fence.operationId, lifecycleAdmin);
    }
    if (needsDatabase(existing.type)) {
      const pin = databaseReservation(resources, resources.infraProfile, envFor(existing));
      const reservation = await lifecycleAdmin.rpc("reserve_environment_database", {
        p_op: fence.operationId, p_generation: fence.generation, p_pin: pin,
      });
      if (reservation.error) environmentUnavailable();
      resources.databasePin = pin;
    }
  }

  type Enrollment = Awaited<ReturnType<typeof readStageOneDeploymentEnrollment>>;

  // Direct finalization and approved promotions share target credentials,
  // migrations, FC candidate evidence and the fenced stable-alias commit.
  async function applyDeployment({
    existing, resources, lifecycleAdmin, fence, ops, ownerFence, versioned, claimed, requestHash,
    usesAppCodeDomain, release, declaration, migrations, image, deployedGitSha, artifactVerification,
    commit, forgeHosted, b1, enrollment, readEnrollment, stageOne, archiveAttemptId, verificationSignal,
    promotionArchiveAttemptId, onInvoke,
  }: {
    existing: any; resources?: ResourceTarget; lifecycleAdmin: any;
    fence: Parameters<typeof assertFence>[0] | null; ops?: EnvironmentOperations; ownerFence?: OperationFence;
    versioned: boolean; claimed: any; requestHash: string; usesAppCodeDomain: boolean;
    release?: PromotionApplyInput["release"]; declaration: ReturnType<typeof parseAppDeployDeclaration>;
    migrations: ReturnType<typeof parseAppMigrations>; image?: string; deployedGitSha: string | null;
    artifactVerification: ReturnType<typeof parseArtifactVerification>; commit: ReturnType<typeof environmentCommit> | null;
    forgeHosted: boolean; b1?: Awaited<ReturnType<typeof prepareB1Deployment>>;
    enrollment: Enrollment; readEnrollment: () => Promise<Enrollment>; stageOne: boolean;
    archiveAttemptId?: string; verificationSignal?: AbortSignal; promotionArchiveAttemptId?: string;
    onInvoke: () => void;
  }) {
    const appId = existing.id;
    const cloud = platformFor(existing);
    // Convenience env for the app's own code. The login wall does not
    // depend on it: the proxy gateway enforces the wall before a request
    // reaches the function at all, so an app that has never been redeployed
    // is still protected the moment auth_mode flips.
    let platformAuthEnv: Record<string, string> | undefined;
    if (resources?.initial === false || (existing.auth_mode ?? "none") === "platform") {
      platformAuthEnv = buildPlatformAuthEnv({ appId, slug: existing.slug, appCode: existing.app_code, usesAppCodeDomain,
        functionNamingMode: existing.function_naming_mode, environmentCode: existing.environment_code });
    }
    // Which database this app's data lives in is a fact decided once, at
    // the first successful finalize — not a property re-derived from the
    // team's CURRENT org. `teams.oid` is nullable and nothing guards it, so
    // re-deriving after it changes would provision a brand-new empty schema
    // in a different database and take the app live with no data. Deploy
    // where the data already is.
    const orgId = existing.org_id ?? null;
    if (fence) await assertFence(fence, lifecycleAdmin);
    const enabled = await secretModeEnabled(lifecycleAdmin);
    if (ops && !enabled) environmentUnavailable();
    if (enabled && (!resources || !fence || resources.orgId !== orgId ||
        resources.functionName !== existing.fc_function_name || fence.appId !== appId)) environmentUnavailable();
    const owner: OperationFence | undefined = ownerFence;
    const runtime = enabled ? await readBoundRuntime(lifecycleAdmin, resources!,
      versioned ? () => readServingFunction(resources, existing, resources!.region) : readAppFunction,
      { exists: appFunctionExists, fence: owner }) : undefined;
    const checkFence = async () => {
      verificationSignal?.throwIfAborted();
      await assertFence(fence!, lifecycleAdmin);
    };
    const databasePassword = runtime !== undefined && needsDatabase(existing.type)
      ? await resolveDatabasePassword({
        admin: lifecycleAdmin, resources: resources!, appId, orgId, slug: existing.slug, runtime, fence: owner,
        deployedType: existing.deployed_type, env: envFor(existing), checkFence,
      })
      : undefined;
    verificationSignal?.throwIfAborted();
    if (fence) await assertFence(fence, lifecycleAdmin);
    const callbacks = !!readAppsCloudApiUrl();
    const credentials = runtime === undefined ? undefined : await resolveRuntimeSecrets({
      admin: lifecycleAdmin, appId, appEnvironmentId: resources!.environmentId, runtime, checkFence, fence: owner,
      storage: !!cloud.appStorage && callbacks, action: callbacks,
      caller: enrollment?.caller, readEnrollment,
      database: databasePassword === undefined ? undefined : {
        database: resources!.database, schema: resources!.schema, role: resources!.role,
        password: databasePassword, env: envFor(existing),
      },
    });
    const storageEnv = await buildStorageEnvForFinalize(existing, verificationSignal, resources, credentials?.values);
    verificationSignal?.throwIfAborted();
    const actionEnv = await buildActionEnvForFinalize(existing, verificationSignal, credentials?.values, resources?.environmentId);
    verificationSignal?.throwIfAborted();
    let cronSigningKey = credentials?.values[APP_CRON_SIGNING_KEY_ENV];
    // Only the compatibility protocol permits optional unsigned Cron.
    if (!credentials) {
      try {
        cronSigningKey = await ensureAppCronSigningKey(lifecycleAdmin, appId);
      } catch (error) {
        verificationSignal?.throwIfAborted();
        if (error instanceof ApiError && error.code === "app_secrets_unavailable") throw error;
        if (await secretModeEnabled(lifecycleAdmin)) environmentUnavailable();
        console.warn("[apps] legacy deploy without a cron signing key", { appId });
      }
    }
    const cronSigningEnv = cronSigningKey ? { [APP_CRON_SIGNING_KEY_ENV]: cronSigningKey } : undefined;
    // Read at finalize, not at deploy start: an env edit made while a build
    // was running belongs to the function that is about to be written, and
    // reading it earlier would ship the previous values under a deploy the
    // operator watched succeed after their change.
    if (ops && (!Array.isArray(claimed.variables) || !claimed.envDeployedAt)) environmentUnavailable();
    const userEnv = await buildUserEnvForFinalize(appId, ops ? claimed.variables : undefined, resources);
    verificationSignal?.throwIfAborted();
    if (stageOne) stripStageOneDeployEnv(userEnv);
    const envDeployedAt = ops ? claimed.envDeployedAt : new Date().toISOString();
    if (fence) await assertFence(fence, lifecycleAdmin);
    // Only a server-owned M2 claim may opt into C1. The old B2 claim
    // has no such field, and M1 blocks legacy claims on managed sites.
    let fcCandidate: ReturnType<typeof candidateDeployment> | undefined;
    let finishCandidate: (ref: import("../../app-environments/fc-state.js").VersionRef,
      proof: ReturnType<typeof functionBinding>, deployment: object) => Promise<unknown>;
    let fcProof: ReturnType<typeof functionBinding> | undefined;
    if (versioned !== (claimed.fcCandidate !== undefined)) throw unknownRelease();
    if (owner && versioned) {
      if (!ops || !resources || !release || !forgeHosted || image || b1 || !credentials) environmentUnavailable();
      const env = envFor(existing);
      const compute = resolveAppPlatform(resources.infraProfile).platform?.compute;
      const entry = compute?.ops({ originAuth: readAppsOriginAuthConfig(env) }).stableEntry?.({
        ...appFunctionTargetFromRow(existing), appId, slug: existing.slug,
        ...(resources.initial === false && { originEnvironmentId: owner.environmentId }),
      });
      if (!entry || !compute.fcVersions) environmentUnavailable();
      fcCandidate = candidateDeployment({
        admin: lifecycleAdmin, env, ops, release, resources, requestHash, plan: claimed.fcCandidate,
        database: needsDatabase(existing.type) ? resources.databasePin : null,
        fence: owner, entry, versions: config => compute.fcVersions(config), checkFence,
      });
      finishCandidate = async (ref, proof, deployment) => {
        const service = createFcSwitch({
          entry,
          versions: compute.fcVersions(),
          ...aliasCheckpoints(ops, requestHash),
          load: async f => {
            await checkFence();
            if (!usesPrivateFcOrigin()) environmentUnavailable();
            return fcCandidate!.entryPlan(ref);
          },
          step: (f, step, data) => ops.fcSwitch(f, step, {
            ...data, requestHash, ...(step === "finish" && {
              deployment: { ...deployment, fc_endpoint: data.entry!.endpoint },
              functionBinding: { ...proof, triggerId: data.entry!.triggerId },
            }),
          }),
        });
        return service.switchAndCommit(owner, {
          operationId: owner.operationId, from: claimed.fcCandidate.from, to: ref.versionId,
        }, ref.target);
      };
    }
    const providerInput = {
      ...(fcCandidate && { fcCandidate }),
      ...(promotionArchiveAttemptId && { promotionArchiveAttemptId }),
      ...(fence ? { requireConfirmedDeployment: true } : {}),
      ...appFunctionTargetFromRow(existing),
      ...(resources ? { resources } : {}),
      appId,
      slug: existing.slug,
      orgId,
      appType: existing.type,
      ...(databasePassword !== undefined ? { databasePassword } : {}),
      fcFunctionName: existing.fc_function_name,
      ossObjectName: release ? release.ossObjectName ?? "" : resources ? resources.artifactKey ?? "" : appOssObjectName(appId, archiveAttemptId),
      ...(release?.ossBucketName ? { ossBucketName: release.ossBucketName, archiveEvidence: release.archiveEvidence } : {}),
      platformAuthEnv,
      ...(enrollment ? { stageOneEnv: enrollment.env, verificationSignal } : {}),
      ...(b1 && { b1Deployment: b1.source, verificationSignal }),
      // Both are platform-injected env; finalizeDeploy merges this map
      // whole, so the action env rides it whether or not storage is on.
      storageEnv: storageEnv || actionEnv ? { ...storageEnv, ...actionEnv } : undefined,
      cronSigningEnv,
      ...(credentials ? { verifyRuntimeSecrets: credentials.verify } : {}),
      ...(owner && { deploymentEnvironmentId: owner.environmentId }),
      userEnv,
      // What the daemon read out of the app's own declaration.
      declaration,
      image: release ? release.image : image,
      // The repo's migrations/*.sql at the built revision; run before the
      // function is touched (app-migrations.ts).
      migrations,
      gitCommitSha: deployedGitSha,
    };
    onInvoke();
    const r = await cloud.finalizeDeploy(providerInput);
    if (!!fcCandidate !== !!r.candidate) throw unknownRelease();
    if (fence && !fcCandidate && r.providerOutcome !== "confirmed") throw unknownDeploymentOutcome();
    let gateway: ReturnType<NonNullable<typeof b1>["gateway"]> | undefined;
    if (resources && commit) {
      const raw = await readAppFunction(resources.functionName, resources.region, resources.infraProfile);
      const proof = functionBinding(resources, raw);
      if (owner && !image) {
        const body = raw?.body ?? raw;
        const evidence = r.deploymentEvidence;
        if (evidence?.artifactKind !== "fc-zip-checksum" || !/^[0-9]{1,20}$/.test(evidence.artifactIdentity) ||
            (body.state != null && body.state !== "Active") ||
            (body.lastUpdateStatus != null && body.lastUpdateStatus !== "Successful") ||
            body.codeChecksum !== evidence.artifactIdentity || body.customContainerConfig ||
            !/^[a-f0-9]{32}$/.test(evidence.deployMarker) ||
            body.environmentVariables?.TEAMCLU_DEPLOY_MARKER !== evidence.deployMarker ||
            body.environmentVariables?.TEAMCLU_APP_ENVIRONMENT_ID !== owner.environmentId ||
            body.environmentVariables?.TEAMCLU_APP_ID !== owner.appId) throw unknownRelease();
      }
      if (owner && image) {
        const body = raw?.body ?? raw;
        const evidence = r.deploymentEvidence;
        const digest = immutableImageDigest(image);
        if (!digest || evidence?.artifactKind !== "image-sha256" || evidence.artifactIdentity !== digest ||
            body.state !== "Active" || body.lastUpdateStatus !== "Successful" ||
            !/^[a-f0-9]{32}$/.test(evidence.deployMarker) ||
            body.environmentVariables?.TEAMCLU_DEPLOY_MARKER !== evidence.deployMarker ||
            body.environmentVariables?.TEAMCLU_APP_ENVIRONMENT_ID !== owner.environmentId ||
            body.environmentVariables?.TEAMCLU_APP_ID !== owner.appId ||
            !body.customContainerConfig?.resolvedImageUri?.endsWith("@sha256:" + digest)) throw unknownDeploymentOutcome();
      }
      if (r.deploymentEvidence && proof.id !== r.deploymentEvidence.functionId) throw unknownDeploymentOutcome();
      if (owner && !fcCandidate && (typeof r.triggerId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(r.triggerId)))
        throw unknownDeploymentOutcome();
      gateway = b1?.gateway(r.deploymentEvidence, (raw?.body ?? raw).environmentVariables, envFor(existing));
      if (fcCandidate) fcProof = proof;
      else commit.bindFunction(owner ? { ...proof, triggerId: r.triggerId } : proof);
    }
    const deployment = {
      fc_status: "live",
      uses_app_code_domain: usesAppCodeDomain,
      fc_endpoint: r.fcEndpoint,
      // Both until P3.4 drops git_commit_sha (an older FC reads it).
      ...(enrollment ? { deployed_revision: enrollment.appRevision, git_commit_sha: deployedGitSha }
        : deployedGitSha ? { deployed_revision: deployedGitSha, git_commit_sha: deployedGitSha } : {}),
      // What is now running, as opposed to what the deploy set out to
      // build. They differ when an app's declaration changed mid-deploy.
      runtime: declaration.build.kind,
      start_spec: declaration.start,
      artifact_verification: artifactVerification,
      // The function that just went live carries this auth_mode's env.
      // Recording it here is what lets `authModePendingRedeploy` clear —
      // and what makes the pending state a property of the row rather
      // than of one desktop's memory.
      deployed_auth_mode: existing.auth_mode ?? "none",
      // And the type this finalize actually built with — the value read
      // above and handed to needsDatabase, not whatever the row says by
      // now: a PATCH that lands while the function is being written did
      // not reach it. Clears `typePendingRedeploy`.
      deployed_type: existing.type,
      // Same idea for the environment: what is baked into the function
      // that just went live. Compared against env_updated_at to tell the
      // operator their last env change is not live yet.
      env_deployed_at: envDeployedAt,
      // Backfill for rows created before createApp settled the tenant.
      //
      // This used to be gated on `needsDatabase(existing.type)`, because
      // org_id then meant "the org database this app's schema lives in"
      // and a static app has no schema anywhere. Under the live-tenant
      // meaning (20260923200000) every app has a tenant, static ones
      // included — they have a login wall like any other.
      //
      // The data plane does not get confused by that: it gates on the
      // app TYPE before it ever reads org_id (the `app_has_no_database`
      // 409 above the read in appDataTarget, and the same check in
      // app-deploy), so a non-null org_id on a static app never sends
      // anyone looking for a schema.
      ...(orgId ? { org_id: orgId } : {}),
      provision_error: null,
      deploy_token: null,
      deploy_use_app_code_domain: null,
      deploy_started_at: null,
      updated_at: new Date().toISOString(),
    };
    verificationSignal?.throwIfAborted();
    if (fcCandidate) {
      if (!r.candidate || !fcProof || !owner || !ops) throw unknownRelease();
      await finishCandidate!(r.candidate, fcProof, deployment);
    }
    return { deployment, gateway, r, owner, switched: !!fcCandidate };
  }

  const repository = {
    async [promotionApply](input: PromotionApplyInput): Promise<void> {
      const { admin, ops, fence, release, requestHash } = input;
      const { appId, environmentId, attemptId, token } = fence;
      const existing = { ...input.projection };
      const { source } = release.manifest;
      const revision = source.commitSha;
      const declaration = parseAppDeployDeclaration(input.declaration);
      const migrations = parseAppMigrations(input.migrations);
      if (!attemptId || !token || existing.id !== appId || source.appId !== appId ||
          source.appEnvironmentId === environmentId || !isHostedRepositoryId(source.repositoryId) ||
          !release.archiveEvidence || !release.ossObjectName || !release.ossBucketName || release.image ||
          isContainerKind(declaration.build.kind) || declaration.start.healthCheckPath ||
          !usesPrivateFcOrigin() || !["data_app", "static_web"].includes(existing.type)) environmentUnavailable();
      await assertFence(fence, admin);
      const resources = await hydrateResources(existing, { appId, environmentId, mode: "active" }, attemptId, fence, admin);
      if (!resources || resources.restoreOperationId || resources.functionName !== existing.fc_function_name ||
          resources.artifactBucket !== release.ossBucketName) environmentUnavailable();
      // A promotion cannot adopt LATEST. The database checks gateway dependencies
      // under the operation lock before granting the FC candidate claim.
      if (resources.currentDeploymentId) {
        if (await ops.readFcMode(environmentId) !== "stable" ||
            resources.bindings.find(b => b.purpose === "trigger")?.evidence?.version !== "stable") environmentUnavailable();
        existingFcEntry(resources, resources.currentDeploymentId, existing.fc_endpoint);
      } else if (resources.functionId || resources.bindings.some(b => b.purpose === "trigger")) environmentUnavailable();
      verifyDeployLogs(resources, existing);
      const usesAppCodeDomain = existing.uses_app_code_domain === true || existing.deploy_use_app_code_domain === true;
      assertDeployAllowed({ ...appFunctionTargetFromRow(existing), slug: existing.slug, id: appId,
        usesAppCodeDomain, auth_mode: existing.auth_mode, runtime: existing.runtime });
      validateAppOrigin({ ...appFunctionTargetFromRow(existing), slug: existing.slug }, existing.infra_profile);
      const cloud = platformFor(existing);
      if (!cloud.finalizeDeploy) throw deployUnavailable(cloud.deployUnavailableReason);
      const commit = environmentCommit(fence, token, attemptId, revision, requestHash, ops);
      const claim = fcClaim(existing, resources, usesAppCodeDomain, declaration, release, requestHash, revision, revision);
      await reserveDeployResources(existing, resources, fence, admin, true);
      const claimed = await ops.claimFc(fence, claim);
      let invoked = false;
      try {
        const { switched } = await applyDeployment({
          existing, resources, lifecycleAdmin: admin, fence, ops, ownerFence: fence, versioned: true,
          claimed, requestHash, usesAppCodeDomain, release, declaration, migrations, deployedGitSha: revision,
          artifactVerification: null, commit, forgeHosted: true, enrollment: null, readEnrollment: async () => null,
          stageOne: true, promotionArchiveAttemptId: release.archiveEvidence.locator.split("/")[5],
          onInvoke: () => { invoked = true; },
        });
        if (!switched) throw unknownRelease();
      } catch (error: any) {
        if (error?.code === "fc_candidate_conflict" || error?.providerOutcomeUnknown) throw error;
        if (invoked && error?.providerOutcome !== "not_written") throw unknownRelease();
        await ops.fcSwitch(fence, "not_written", { requestHash, revision });
        throw error;
      }
      invalidateAppHosts({ id: appId, slug: existing.slug, appCode: existing.app_code, usesAppCodeDomain,
        customDomain: existing.custom_domain });
    },

    ...makeRollbackRepo({
      getCurrentUser, serviceRoleClient,
      async resolve(snapshot, admin, { appId, appEnvironmentId: environmentId }) {
        const { selected, live, app, variables, manifests } = snapshot;
        const row = await runtimeEntry(admin, appId, environmentId);
        if (!row?.multi || row.fc_status !== "live" || app.id !== appId || app.infra_profile !== row.infra_profile ||
            !["static_web", "data_app"].includes(app.type) || app.type !== app.deployed_type ||
            !app.start_spec?.port || app.start_spec.healthCheckPath || !Array.isArray(variables) ||
            !forge.hostsRepo(app)) environmentUnavailable();
        const r = await resourceTarget({ appId, environmentId, mode: "active" }, null, admin, process.env, row);
        const trigger = r.bindings.find(b => b.purpose === "trigger")?.evidence;
        if (r.initial !== (row.initial_environment_id === environmentId) || String(r.generation) !== snapshot.generation ||
            trigger?.version !== "stable" || trigger.stableVersionId !== live.versionId) environmentUnavailable();
        const env = envFor(row);
        const origin = { appId, slug: row.slug, appCode: row.app_code, functionNamingMode: r.functionNamingMode,
          environmentCode: r.environmentCode, ...(r.initial === false && { originEnvironmentId: environmentId }) };
        const policy = fcGatewayPolicy({ ...origin, id: appId, environmentId, initialEnvironmentId: row.initial_environment_id,
          usesAppCodeDomain: row.uses_app_code_domain, orgId: row.org_id, authMode: row.auth_mode ?? "none",
          authScope: row.auth_scope, authAudience: row.auth_audience, authRules: row.auth_rules,
          customDomain: row.custom_domain, customDomainVerifiedAt: row.custom_domain_verified_at }, env);
        const compute = resolveAppPlatform(r.infraProfile).platform?.compute;
        const versions = compute?.fcVersions?.();
        const entry = compute?.ops({ originAuth: readAppsOriginAuthConfig(env) }).stableEntry?.(origin);
        if (!versions?.readVersionConfig || !entry) environmentUnavailable();
        const bound = existingFcEntry(r, snapshot.servingId, row.fc_endpoint);
        const plan = { ...bound, ...policy, mode: "stable" as const, versionId: selected.versionId, checksum: selected.entry.checksum,
          minInstances: (app.start_spec.alwaysOn ? 1 : 0) as 0 | 1,
          config: await versions.readVersionConfig({ target: bound.target, versionId: selected.versionId }) };

        const liveConfig = await versions.readVersionConfig({ target: bound.target, versionId: live.versionId });

        const { desired, database } = await currentFcEnvironment(admin, r, { ...app, ...row }, variables, policy.login);
        return { versions, entry, plan, liveConfig, desired, async capture(d) {
          const manifest = manifests[d.targetDeploymentId];
          if (!isHostedRepositoryId(manifest?.source?.repositoryId) || manifest.artifact.kind !== "zip" ||
              manifest.artifact.digest !== d.artifactDigest || manifest.artifact.crc64 !== d.entry.checksum) environmentUnavailable();
          const ref = { target: bound.target, versionId: d.versionId };
          const config = d === selected ? plan.config : liveConfig;
          assertFcVersionConfig(config, bound.target);
          await entry.verify({ ...plan, config, versionId: d.versionId, checksum: d.entry.checksum }, d.versionId);
          return createFcEvidenceReader({
            admin, env, readVersion: versions.readVersion,
            readAttempt: async () => releaseEvidenceAttempt(ref, d.targetDeploymentId,
              { manifest, configRef: d.evidence.configRef }, desired, database),
          }).captureEvidence(bound.target, d.targetDeploymentId);
        } };
      },
    }),
    appEnvironmentId: null as string | null,
    withAppEnvironment(appEnvironmentId: string) {
      return { ...this, appEnvironmentId };
    },

    async actionScope(appId: string, level: AppPermissionLevel) {
      const permission = await this.resolveAppCallerPermissionForApp({id: appId});
      if (!permission) throw new ApiError(404, "not_found", "App not found");
      const access = await serviceAccess({id:appId}, this.appEnvironmentId, permission, level, level !== "read");
      return access.resources?.environmentId ?? null;
    },

    // --- Apps domain (production passthrough) ---
    //
    // With the caller's bearer forwarded, RLS already enforces visibility on
    // amux.apps / amux.sessions, so these methods carry no manual visibility
    // WHERE clause. mapApp exposes the canonical 12-key contract shape.

    async listApps(input: { limit?: number; [scope: string]: unknown }) {
      return (await this.listAppsPage(input)).items;
    },

    /**
     * Apps as `/v1/apps*` answers them: the platform's fields, the forge's,
     * and the product's (AppTenantHooks.fields). Every response that carries
     * an app goes through here (or through list / detail, which add
     * `decorate`), so no client ever sees one without the product's fields.
     */
    async presentApps(rows: any[]) {
      if (rows.length === 0) return [];
      rows = await withRepos(rows);
      await hydrateEntryCodes(rows);
      const fields = await tenantFactory(this).fields(rows);
      return rows.map((r: any, i: number) => ({ ...appView(r), ...fields[i] }));
    },

    async presentApp(row: any) {
      return (await this.presentApps([row]))[0];
    },

    /**
     * One page of a team's apps, newest first, and where the next starts.
     *
     * The cursor is made here, from the raw row, not by the route from the
     * mapped one: `mapApp` rounds `created_at` to milliseconds, and a keyset
     * on the rounded value would skip every row created later in that same
     * millisecond. `id` breaks ties so rows sharing a timestamp are neither
     * skipped nor repeated.
     */
    async listAppsPage({ limit = 100, cursor = null, ...scope }: {
      limit?: number;
      cursor?: { createdAt: string; id?: string | null } | null;
      /** The tenant's own list arguments (AppTenantHooks.scopeList). */
      [scope: string]: unknown;
    }) {
      const tenant = tenantFactory(this);
      const embed = tenant.listEmbed(scope);
      let query = tenant.scopeList(supabase
        .from("apps")
        .select(embed ? `${APP_COLUMNS}, ${embed}` : APP_COLUMNS), scope)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(limit);
      if (cursor?.createdAt) query = applyKeysetCursor(query, "created_at", cursor.createdAt, cursor.id);
      const { data, error } = await query;
      if (error) throw error;
      const rows = await withRepos((data ?? []) as any[]);
      const fields = await tenant.fields(rows);
      const extra = await tenant.decorate(rows, fields);
      const summaries = await environmentSummaries(rows.map(row => row.id));
      const selectable = await hydrateEntryCodes(rows.filter(row => !summaries.get(row.id)?.multiEnvironmentEnabledAt),
        summaries.size > 0);
      // Checkout is app-scoped. Never derive Git rights from an environment role.
      const managers = new Set<string>();
      const checkoutReaders = new Set<string>();
      await Promise.all(rows.filter(row => selectable.has(row.id) || summaries.get(row.id)?.multiEnvironmentEnabledAt).map(async row => {
        const access = await callerAccess(row.id);
        if (access) checkoutReaders.add(row.id);
        if (access?.level === "admin" && !access.delegated) managers.add(row.id);
      }));
      const last = rows.length >= limit ? rows[rows.length - 1] : null;
      return {
        items: rows.map((r: any, i: number) => {
          const summary = summaries.get(r.id);
          const environmentCapabilities = { canManageEnvironments: managers.has(r.id) };
          // The legacy list has no selected environment. Do not copy the
          // initial environment's address, defaults, deployment or auth rules.
          if (summary?.multiEnvironmentEnabledAt) {
            return { id: r.id, name: r.name, slug: r.slug, type: r.type, ...fields[i],
              createdAt: r.created_at, updatedAt: r.updated_at,
              ...(checkoutReaders.has(r.id) && typeof r.provision_status === "string" && { checkout: {
                provisionStatus: r.provision_status, gitAuthKind: r.git_auth_kind ?? null,
                gitRemoteUrl: checkoutRemote(r.git_remote_url),
              } }),
              multiEnvironmentEnabledAt: summary.multiEnvironmentEnabledAt, environmentMode: "multi" as const, environmentCapabilities };
          }
          return { ...appView(r), ...fields[i], ...extra[i], ...summary,
            environmentMode: appEnvironmentMode(summary?.multiEnvironmentEnabledAt, selectable.has(r.id)), environmentCapabilities };
        }),
        nextCursor: last ? encodeCursor({ createdAt: String(last.created_at), id: last.id }) : null,
      };
    },

    async getAppAuthInfo(appId: string): Promise<AppAuthInfo> {
      const app = await this.getApp(appId);
      if (!app) throw new ApiError(404, "not_found", "app not found");
      // Caller-scoped read: the gateway uses the app tenant pointer, not a
      // currently selected team or a service-role catalog query.
      const { data: raw, error } = await supabase.from("apps")
        .select("org_id, auth_rules").eq("id", appId).maybeSingle();
      if (error) throw error;
      if (!raw) throw new ApiError(404, "not_found", "app not found");
      // The app's own org is the catalog (P2.3): seeing the app already means
      // being a member of that org (amux.caller_apps()), and app_org_catalog
      // is gated on exactly that — from whichever team of the org the caller
      // is in. `org_id` has been NOT NULL since 20260924100000.
      const orgId = raw.org_id ?? null;
      let organization: AppAuthInfo["organization"] = null;
      let roles: AppAuthInfo["roles"] = [];
      if (orgId) {
        const { organization: org, roles: catalog } = await readAppOrgCatalog(supabase, appId, orgId);
        if (!org) throw new ApiError(503, "app_org_unavailable", "application organization metadata unavailable");
        organization = { id: orgId, name: org.name };
        // System roles first, each group still in sort order, as listOrgRoles.
        roles = catalog
          .filter((role: any) => role.status === "active")
          .sort((a: any, b: any) => Number(Boolean(b.is_system)) - Number(Boolean(a.is_system)))
          .map(({ id, code, name, status }: any) => ({ id, code, name, status }));
      }
      return buildAppAuthInfo({
        appId: app.id,
        ...tenantFactory(this).authInfoFields(app),
        organization,
        roles,
        authMode: app.authMode,
        authScope: app.authScope,
        authAudience: app.authAudience,
        authRules: this.appEnvironmentId ? app.authRules : raw.auth_rules ?? [],
      });
    },

    async getApp(appId: string, options?: { includeOriginSecurity?: boolean }) {
      // RLS returns nothing (PGRST116 on .single()) when the app is not
      // visible to the caller; surface that as null so the route 404s.
      const { data: found, error } = await supabase
        .from("apps")
        .select(APP_COLUMNS)
        .eq("id", appId)
        .maybeSingle();
      if (error) throw error;
      if (!found) return null;
      const data = await withRepo(found);
      const tenant = tenantFactory(this);
      const fields = await tenant.fields([data]);
      const [extra] = await tenant.decorate([data], fields);
      const permission = await this.resolveAppCallerPermissionForApp(data);
      // An org grant alone makes the old app row visible, but grants no
      // environment access. Check the sticky marker using caller RLS only.
      let summary: AppEnvironmentSummary | undefined;
      let deploymentReceipt;
      if (permission) {
        if (this.appEnvironmentId) {
          const scope = await serviceAccess(data, this.appEnvironmentId, permission, "read");
          if (scope.resources && !Array.isArray(data.auth_rules)) environmentUnavailable();
          permission.level = scope.level;
          if (scope.resources) {
            summary = { environmentMode: "multi" };
            const progress = await releaseStatus(permission.callerUserId, data.id, this.appEnvironmentId);
            data.deploy_attempt_id = progress.attemptId;
            data.deploy_started_at = progress.startedAt;
            data.deploy_token = ["reserved", "uploading"].includes(progress.state) ? true : null;
            if (["awaiting_build", "building", "deploying"].includes(progress.state)) data.fc_status = progress.state;
            if (progress.state === "failed" || progress.state === "expired") data.fc_status = "deploy_error";
            if (progress.deploymentReceipt && data.fc_status === "live" &&
                scope.resources.currentDeploymentId === progress.attemptId) {
              deploymentReceipt = verifiedReceipt(progress, this.appEnvironmentId, progress.attemptId,
                progress.deploymentReceipt.artifactDigest);
            }
          }
          else {
            ({ summary } = await resolveAuthorizedTarget(data.id, this.appEnvironmentId, "detail"));
            if (summary?.multiEnvironmentEnabledAt === null && await expiredPilotReservation(data, this.appEnvironmentId)) {
              // withRepo made a presentation copy. B1/A1 begin owns reclamation.
              data.deploy_token = null;
            }
          }
        } else {
          ({ summary } = await resolveAuthorizedTarget(data.id, this.appEnvironmentId, "detail"));
        }
      } else {
        if (this.appEnvironmentId !== null) return null;
        summary = (await environmentSummaries([data.id])).get(data.id);
        if (summary?.multiEnvironmentEnabledAt != null) {
          throw new ApiError(409, "app_environment_required", "Specify appEnvironmentId for this operation");
        }
      }
      const selectable = permission && await hydrateEntryCodes([data], summary?.multiEnvironmentEnabledAt === null);
      let copyPendingMigrationNames: string[] | undefined;
      if (data.copy_deployment_pending && permission?.level === "admin" && !permission.inherited) {
        const admin = await serviceRoleClient("review pending copy migrations");
        const { data: names, error } = await admin.rpc("app_copy_pending_migration_names", {
          p_app: appId, p_user: permission.callerUserId,
        });
        if (error) throw error;
        if (Array.isArray(names) && names.length <= MAX_MIGRATIONS
          && names.every(name => typeof name === "string" && MIGRATION_NAME.test(name))) {
          copyPendingMigrationNames = names;
        }
      }
      return { ...appView(data), ...fields[0], ...summary, canManageDeployment: permission?.level === "admin", ...extra,
        environmentMode: summary?.environmentMode ?? appEnvironmentMode(summary?.multiEnvironmentEnabledAt, !!this.appEnvironmentId || !!selectable?.has(data.id)),
        ...(this.appEnvironmentId ? { appEnvironmentId: this.appEnvironmentId,
          canDeploy: !!permission && await canDirectDeploy(permission.callerUserId, data.id, this.appEnvironmentId).catch(() => false),
        } : {}),
        ...(deploymentReceipt ? { deploymentReceipt } : {}),
        ...(copyPendingMigrationNames ? { copyPendingMigrationNames } : {}),
        ...(options?.includeOriginSecurity === false ? {} :
          { originSecurity: projectOriginSecurity(await readAppOriginSecurity(data)) }) };
    },

    async createApp(input: {
      name: string;
      type: string;
      gitRemoteUrl?: string | null;
      /**
       * The code is already a git checkout on the caller's machine, so this
       * deployment provisions no repo for it.
       *
       * Distinct from "no `gitRemoteUrl`", which has always meant "mint a Gitea
       * repo": a local checkout with no `origin` supplies neither a URL nor a
       * reason to create one, and without this flag it would silently get a
       * Gitea repo it never pushes to.
       */
      localOnly?: boolean;
      /** The tenant's own create arguments (AppTenantHooks.prepareCreate). */
      [tenantField: string]: unknown;
    }) {
      // The tenant authorizes the create and says which org the app is in
      // (it throws to refuse); nothing has been written yet.
      const tenant = tenantFactory(this);
      const placement = await tenant.prepareCreate(input);
      const slug = slugify(input.name);
      const importUrl = input.gitRemoteUrl?.trim() || null;
      const localOnly = input.localOnly === true;
      if (!importUrl && !localOnly) forge.assertCanHostRepo();
      const tenantColumns = await placement.writeColumns({ slug });
      // The creating account, written by the platform (P3.2). P2.1's trigger
      // keeps an explicit value; until P3.4 it would otherwise derive it from
      // the product's creating actor.
      const createdByUserId = await currentUserId();

      let row: any;
      for (let attempt = 0; attempt < 5; attempt++) {
        const result = await supabase
          .from("apps")
          .insert({
            ...tenantColumns,
            org_id: placement.orgId,
            created_by_user_id: createdByUserId,
            function_naming_mode: "app_code",
            name: input.name,
            slug,
            type: input.type,
            git_remote_url: importUrl,
            // A local checkout needs no provisioning at all — the files are
            // already there. Leaving it `pending` would send the desktop down
            // the seed path, which writes the starter template over whatever the
            // user pointed us at.
            provision_status: localOnly ? "ready" : "pending",
          })
          .select(APP_COLUMNS)
          .single();
        if (!result.error) {
          row = result.data;
          break;
        }
        // Retry only the random-code collision; name/slug and other errors
        // must still reach the caller. Reuse the tenant's columns as written.
        if (
          result.error.code !== "23505" ||
          !String(result.error.message).includes('"apps_app_code_key"') ||
          attempt === 4
        ) {
          throw result.error;
        }
      }

      // Initial environment binding commits with the INSERT. Provisioning
      // needs only the returned app, so keep it independent of another read.
      await placement.created(row);

      // Both import paths stop here: the app's code lives somewhere we did not
      // provision, so there is no repo of ours to create and no deploy key to
      // hold. Its auth kind stays null, which is what makes deploy build the
      // workdir as it sits. The forge records where an import lives (P3.3;
      // the legacy column above is projected there too until P3.4).
      if (importUrl) await forge.recordImportedRepo(row.id, importUrl);
      if (importUrl || localOnly) return this.presentApp(row);

      try {
        // Ours to host: the forge creates the repo, records it, and says
        // where it lives; the legacy columns follow until P3.4.
        const repo = await forge.provisionRepo(row);
        const { data: updated, error: updErr } = await supabase
          .from("apps")
          .update({
            git_remote_url: repo.remoteUrl,
            git_auth_kind: repo.authKind,
            provision_status: "repo_created",
            provision_error: null,
            updated_at: new Date().toISOString(),
          })
          .eq("id", row.id)
          .select(APP_COLUMNS)
          .single();
        if (updErr) throw updErr;
        await forge.appAccessChanged(row.id);
        return this.presentApp(updated);
      } catch (e: unknown) {
        const msg = e instanceof ApiError ? e.message : String((e as Error)?.message ?? e);
        const { data: errored, error: errUpd } = await supabase
          .from("apps")
          .update({
            provision_status: "error",
            provision_error: msg,
            updated_at: new Date().toISOString(),
          })
          .eq("id", row.id)
          .select(APP_COLUMNS)
          .single();
        if (errUpd) throw errUpd;
        if (e instanceof ApiError) throw e;
        throw forge.provisionFailed(msg, { app: await this.presentApp(errored) });
      }
    },

    async updateApp(
      appId: string,
      patch: {
        name?: string;
        copyDeploymentConfirmed?: unknown;
        visibility?: string;
        provisionStatus?: string;
        /**
         * Why the client moved `provisionStatus` to `error` (deploy key fetch,
         * daemon seed, local folder). Stored in `provision_error`; ignored for
         * any other status.
         */
        provisionError?: string;
        fcStatus?: string;
        deployError?: string;
        deployToken?: string;
        attemptId?: string;
        authMode?: string;
        authAudience?: string;
        authScope?: string;
        /** Raw from the client; parsed and validated before it is stored. */
        authRules?: unknown;
        /**
         * Raw from the client. Takes effect on the next deploy — see
         * `typePendingRedeploy` in mapApp.
         */
        type?: unknown;
      },
    ) {
      const { data: cur, error: selectError } = await supabase
        .from("apps")
        .select(
          "id, function_naming_mode, provision_status, fc_status, name, slug, app_code, uses_app_code_domain, auth_mode, auth_audience, auth_scope, auth_rules, oauth_client_id, oauth_app_id, org_id, custom_domain, deploy_token, deploy_started_at",
        )
        .eq("id", appId)
        .maybeSingle();
      if (selectError) throw selectError;
      // RLS decides visibility. Check admin before changing OAuth, secrets,
      // or other settings that may require a service-role write.
      if (!cur) return null;
      const deployment = typeof patch.fcStatus === "string" ? await this.deploymentTarget(appId) : undefined;
      if (deployment?.ops) {
        const { ops } = deployment;
        if (!["building", "deploy_error"].includes(patch.fcStatus!) ||
            Object.keys(patch).some(k => !["fcStatus", "deployToken", "deployError", "attemptId"].includes(k))) {
          throw new ApiError(409, "lifecycle_conflict", "Report the build transition separately");
        }
        const { operation } = await ops.read(cur, false, true);
        if (!patch.deployToken || patch.deployToken !== operation?.token || !patch.attemptId || patch.attemptId !== operation.attemptId) {
          throw new ApiError(409, "deploy_token_mismatch", "Build callback does not own this deployment");
        }
        const row = await ops.transition(patch.fcStatus === "building" ? "building" : "buildFailed", operation);
        return this.presentApp({ ...row, environment_code: cur.environment_code });
      }
      const authPatch = Object.keys(patch).length > 0 &&
        Object.keys(patch).every(k => ["authMode","authRules","authAudience","authScope"].includes(k));
      const scopedAuth = authPatch && !!this.appEnvironmentId;
      const callerPermission = deployment?.permission ?? (scopedAuth
        ? await this.resolveAppCallerPermissionForApp({ id: appId }) : await this.requireVisibleAppAdmin({ id: appId }));
      if (!callerPermission) return null;
      const auth = scopedAuth ? await serviceAccess(cur, this.appEnvironmentId, callerPermission, "admin", true) : undefined;
      const pilotBuild = deployment && callerPermission.level === "write" &&
        ["building","deploy_error"].includes(patch.fcStatus!) &&
        Object.keys(patch).every(k => ["fcStatus","deployToken","deployError","attemptId"].includes(k));
      if (!auth?.persist && !pilotBuild && callerPermission.level !== "admin") {
        throw new ApiError(403, "app_admin_required", "Application admin required");
      }
      if (auth?.persist) this.assertNotInheritedFor(callerPermission, "manage_access");
      if (Object.hasOwn(patch, "copyDeploymentConfirmed")) {
        if (callerPermission.inherited) return null;
        if (patch.copyDeploymentConfirmed !== true || Object.keys(patch).length !== 1) {
          throw new ApiError(400, "validation_failed", "confirm copy deployment separately with copyDeploymentConfirmed: true");
        }
        await resolveAuthorizedTarget(appId, this.appEnvironmentId, "write");
        const admin = await serviceRoleClient("confirm first deployment of a copy");
        const { data: confirmed, error } = await admin.rpc("confirm_app_copy_deployment", {
          p_app: appId, p_user: callerPermission.callerUserId,
        });
        if (error) throw error;
        return confirmed === true ? this.getApp(appId) : null;
      }
      // The tenant's own fields of the patch (TeamClu: visibility).
      const tenant = tenantFactory(this);
      const tenantSet = tenant.updateColumns(patch);
      // The product's fields as they stood, to tell whether this changed them.
      const fieldsBefore: Record<string, unknown> | null = Object.keys(tenantSet).length > 0
        ? (await tenant.fields([{ ...cur, id: appId }]))[0]
        : null;
      // Changing who may reach the app is managing access; a delegate may
      // not, here as on the grant routes. Only an actual change counts, so a
      // settings form that echoes the current value back still saves.
      if ((tenant.accessColumns ?? []).some((col) => col in tenantSet && tenantSet[col] !== fieldsBefore?.[col])) {
        this.assertNotInheritedFor(callerPermission, "manage_access");
      }
      if (!auth && Object.keys(patch).some(k => k.startsWith("auth")) &&
          (await environmentSummaries([appId.toLowerCase()])).get(appId.toLowerCase())?.multiEnvironmentEnabledAt) {
        throw new ApiError(400, "validation_failed", "Edit environment authentication separately");
      }
      const { target: environment } = auth ?? deployment ?? await resolveAuthorizedTarget(appId, this.appEnvironmentId, "write");
      await hydrateEntryCodes([cur]);
      const activeBuild = environment.mode === "active" && typeof patch.fcStatus === "string";
      if (activeBuild && !["building", "deploy_error"].includes(patch.fcStatus)) {
        throw new ApiError(409, "lifecycle_conflict", "Deployment transitions must use their lifecycle operation.");
      }
      if (activeBuild || patch.fcStatus === "deploy_error") {
        if (!patch.deployToken || patch.deployToken !== cur.deploy_token) {
          throw new ApiError(409, "deploy_token_mismatch", "build status must match the current deployment attempt");
        }
        // The client owns the local build, never an active provider finalize.
        if (!["awaiting_build", "building"].includes(cur.fc_status)) {
          throw new ApiError(409, "lifecycle_conflict", "this build no longer owns the deploy state");
        }
        const admin = await serviceRoleClient("validate deployment failure lifecycle");
        const { data: lifecycle, error } = await admin.from("app_lifecycle_operations")
          .select("token, kind, in_flight").eq("app_id", appId).neq("status", "succeeded").maybeSingle();
        if (error) throw error;
        if ((activeBuild && !lifecycle) ||
            (lifecycle && (lifecycle.kind !== "deploy" || lifecycle.token !== patch.deployToken || lifecycle.in_flight))) {
          throw new ApiError(409, "lifecycle_conflict", "this callback does not own the build lifecycle");
        }
      }
      const callerIsCreator = await this.isAppCreator({ ...cur, id: appId });

      // Validated before the auth-mode change below, which has side effects (it
      // writes and deletes secrets with a service-role client): a PATCH that is
      // going to be refused for its `type` must not have done that first.
      const nextType = parseAppType(patch.type);

      const set: any = { updated_at: new Date().toISOString() };
      if (typeof patch.name === "string" && patch.name.length > 0) set.name = patch.name;
      Object.assign(set, tenantSet);
      const tenantBefore = fieldsBefore === null ? null : JSON.stringify(fieldsBefore);
      // Written as-is and nothing else moves: whether the function gets a
      // database is decided at the next finalize (needsDatabase), which also
      // stamps `deployed_type`. Switching away from data_app never drops the
      // schema — it is named from slug + id and provisioning is idempotent, so
      // switching back finds the data where it was.
      if (nextType !== undefined) set.type = nextType;

      const nextAuthMode = parseAuthMode(patch.authMode);
      if (nextAuthMode !== undefined && cur) {
        const fromAuthMode = (cur.auth_mode ?? "none") as AuthMode;
        if (nextAuthMode !== fromAuthMode) {
          const admin = await serviceRoleClient("store app secrets");
          const oauth = await applyAuthModeChange(
            {
              gotrue,
              gotrueUnavailableReason,
              secrets: {
                putSecret: (kind, plaintext) => putAppSecretSupabase(admin, appId, kind, plaintext),
                deleteSecret: (kind) => deleteAppSecretSupabase(admin, appId, kind),
              },
            },
            {
              appId,
              name: cur.name,
              slug: cur.slug,
              appCode: cur.app_code,
              functionNamingMode: cur.function_naming_mode,
              environmentCode: cur.environment_code,
              usesAppCodeDomain: cur.uses_app_code_domain,
              from: fromAuthMode,
              to: nextAuthMode,
              oauthClientId: auth?.persist ? null : cur.oauth_client_id ?? null,
              oauthAppId: cur.oauth_app_id ?? null,
            },
          );
          set.auth_mode = nextAuthMode;
          if (!auth?.persist) {
            set.oauth_client_id = oauth.oauthClientId;
            set.oauth_app_id = oauth.oauthAppId;
          }
        }
      }

      const nextAudience = parseAuthAudience(patch.authAudience);
      if (nextAudience !== undefined) set.auth_audience = nextAudience;

      // Scope and rules are validated as a PAIR, because "paths with nothing
      // required" is only visible when both are known — and the two halves can
      // arrive in separate PATCHes, so whichever is absent is read from the row.
      const nextScope = parseAuthScope(patch.authScope);
      const nextRules = patch.authRules === undefined ? undefined : parseAuthRules(patch.authRules);
      if (nextScope !== undefined || nextRules !== undefined) {
        const scope = nextScope ?? ((cur?.auth_scope ?? "all") as AuthScope);
        const rules = nextRules ?? parseAuthRules(cur?.auth_rules ?? []);
        validateAuthPathConfig(scope, rules);
        if (nextRules !== undefined) {
          // Refuse role codes that are not in the team's active org catalog.
          const wanted = [
            ...new Set(rules.flatMap((r) => (Array.isArray(r.roles) ? r.roles : []))),
          ];
          if (wanted.length > 0 && cur) {
            // The app's org (P2.3); NOT NULL since 20260924100000.
            const orgId = cur.org_id ?? null;
            if (orgId) {
              const { roles: catalog } = await readAppOrgCatalog(supabase, appId, orgId);
              const known = new Set(catalog.filter((r) => r.status === "active").map((r) => r.code));
              const unknown = wanted.filter((c) => !known.has(c));
              if (unknown.length > 0) {
                throw new ApiError(
                  400,
                  "validation_failed",
                  `unknown auth rule role codes: ${unknown.join(", ")}`,
                  { details: { unknown } },
                );
              }
            }
          }
          set.auth_rules = rules;
        }
        if (nextScope !== undefined) set.auth_scope = scope;
      }

      if (auth?.persist) {
        delete set.updated_at;
        if (!isBindingRevision(auth.authRevision)) environmentUnavailable();
        await auth.persist({ ...set, expected_auth_revision: auth.authRevision });
        return this.getApp(appId);
      }
      if (typeof patch.provisionStatus === "string") {
        const from = cur?.provision_status ?? "";
        if (isLegalStatusTransition(from, patch.provisionStatus)) {
          set.provision_status = patch.provisionStatus;
          if (patch.provisionStatus === "error") {
            // The client reports seed failures here, and they happen on the
            // user's machine where nothing server-side can see them. Without
            // the reason the row read `error` with nothing behind it.
            set.provision_error = clientProvisionError(patch.provisionError);
          } else if (patch.provisionStatus === "ready" && from === "error") {
            // A reseed that worked: the old seed failure no longer describes
            // the app.
            set.provision_error = null;
          }
        } else if (set.name === undefined && Object.keys(tenantSet).length === 0 && set.type === undefined) {
          // A settings edit that carries a stale provisionStatus along is still
          // a settings edit; only a PATCH that is nothing BUT the illegal
          // transition is refused.
          throw new ApiError(400, "invalid_status_transition",
            `cannot move provision_status ${from} -> ${patch.provisionStatus}`);
        }
      }
      // Deploy-lifecycle writeback — the desktop owns the daemon-build step of
      // the deploy, so it is the only party that can report that the build never
      // finished. Without it the row stayed at `awaiting_build` indefinitely.
      if (typeof patch.fcStatus === "string") {
        if (!isLegalFcTransition(cur?.fc_status, patch.fcStatus)) {
          throw new ApiError(400, "invalid_deploy_transition",
            `cannot move fc_status ${cur?.fc_status ?? "not_deployed"} -> ${patch.fcStatus}`);
        }
        set.fc_status = patch.fcStatus;
        if (patch.fcStatus === "deploy_error") {
          set.provision_error = typeof patch.deployError === "string" && patch.deployError
            ? patch.deployError
            : "deploy failed";
        }
      }
      // The creator writes with their own token so RLS stays a second gate.
      // An `admin` grantee cannot: `apps_update_if_creator` is creator-only, so
      // their UPDATE would match zero rows and 404 despite being authorized.
      // Same escalation the sibling grant write uses (see setAppAccess).
      const writer = callerIsCreator
        ? supabase
        : await serviceRoleClient("apply authorized app update");
      let update = writer.from("apps").update(set).eq("id", appId);
      if (activeBuild || patch.fcStatus === "deploy_error") {
        // The database clears attempt fields and finishes its lifecycle in
        // this transaction. Guard the write against late results from a build.
        update = update.eq("deploy_token", patch.deployToken).eq("fc_status", cur.fc_status);
        update = cur.deploy_started_at == null ? update.is("deploy_started_at", null) : update.eq("deploy_started_at", cur.deploy_started_at);
      }
      const { data, error } = await update.select(APP_COLUMNS).maybeSingle();
      if (error) throw error;
      if (!data) {
        if (activeBuild || patch.fcStatus === "deploy_error") throw new ApiError(409, "deploy_token_mismatch", "deployment changed before build status was recorded");
        return null;
      }
      // The proxy caches auth settings per host; without this a saved rule waits out the TTL.
      invalidateAppHosts({ id: appId, slug: cur.slug, appCode: cur.app_code, usesAppCodeDomain: cur.uses_app_code_domain, customDomain: cur.custom_domain });
      // A tenant field that changed may change who reaches the app (TeamClu:
      // visibility is read access for the whole org in the forge too).
      if (Object.keys(tenantSet).length > 0) await tenant.updated(data, patch);
      const presented = await this.presentApp({ ...data, environment_code: cur.environment_code });
      if (set.provision_status === "ready") await forge.repoReady?.(appId);
      if (tenantBefore !== null) {
        const after = (await tenant.fields([data]))[0];
        if (JSON.stringify(after) !== tenantBefore) await forge.appAccessChanged(appId);
      }
      return presented;
    },

    /**
     * Authorize a custom-domain write, and hand back the client that can do it.
     *
     * Same shape as updateApp's gate, and for the same two reasons: the caller
     * must hold `admin` on an app they can already SEE (a row we cannot read is
     * not one we may write with a service role), and `apps_update_if_creator`
     * is creator-only — so an authorized admin grantee needs the service-role
     * client or their UPDATE matches zero rows and 404s despite being allowed.
     * That mismatch is the P0 the apps audit found on the deploy methods.
     */
    async authorizeCustomDomainWrite(appId: string): Promise<{ cur: any; writer: any } | null> {
      const { data: cur } = await supabase
        .from("apps")
        .select(
          "id, slug, app_code, function_naming_mode, uses_app_code_domain, custom_domain, custom_domain_token, custom_domain_verified_at",
        )
        .eq("id", appId)
        .maybeSingle();
      if (!cur) return null;
      const permission = await this.resolveAppCallerPermissionForApp({ id: appId });
      if (permission?.level !== "admin") return null;
      await resolveAuthorizedTarget(appId, this.appEnvironmentId, "write");
      await hydrateEntryCodes([cur]);
      const callerIsCreator = await this.isAppCreator(cur);
      const writer = callerIsCreator
        ? supabase
        : await serviceRoleClient("bind an app custom domain authorized by an admin grant");
      return { cur, writer };
    },

    /**
     * The custom domain with the DNS records to publish, for whoever may
     * change it. The records embed the verification token, which is not on the
     * app row, so this is how a client shows them again after a reload —
     * without re-binding, which only an admin could do anyway. Null for a
     * caller who is not an admin of a visible app (404, same as the writes).
     */
    async getAppCustomDomain(appId: string) {
      const gate = await this.authorizeCustomDomainWrite(appId);
      if (!gate) return null;
      return customDomainView(gate.cur);
    },

    async setAppCustomDomain(appId: string, rawDomain: unknown) {
      const gate = await this.authorizeCustomDomainWrite(appId);
      if (!gate) return null;
      const domain = normalizeCustomDomain(rawDomain);

      // Binding the SAME name again is idempotent: same token, verification
      // intact. That makes this the way a client re-reads the DNS records it
      // has to display — the TXT value embeds the token, which is not in the
      // app row, so after a reload there is no other way to show them. Minting
      // a new token there would invalidate a record the owner had already
      // published, purely because they reopened the page.
      //
      // A DIFFERENT name resets both. The proof belongs to one binding, and
      // carrying it over would let a domain that changed hands stay verified.
      const sameDomain = gate.cur.custom_domain === domain;
      const token = (sameDomain && gate.cur.custom_domain_token) || makeDomainToken();
      const verifiedAt = sameDomain ? (gate.cur.custom_domain_verified_at ?? null) : null;

      const { data, error } = await gate.writer
        .from("apps")
        .update({
          custom_domain: domain,
          custom_domain_token: token,
          custom_domain_verified_at: verifiedAt,
          updated_at: new Date().toISOString(),
        })
        .eq("id", appId)
        .select("id, slug, app_code, function_naming_mode, uses_app_code_domain, custom_domain, custom_domain_token, custom_domain_verified_at")
        .maybeSingle();
      if (error) {
        // 23505 is the unique index on lower(custom_domain): another app has
        // it. Say which case it is rather than surfacing a constraint name.
        if ((error as any).code === "23505") {
          throw new ApiError(409, "domain_taken", `${domain} is already bound to another app`);
        }
        throw error;
      }
      if (!data) return null;
      // The old name must stop resolving here immediately, and the new one must
      // not be remembered as a miss from before it existed.
      invalidateAppHosts({ id: appId, slug: gate.cur.slug, appCode: gate.cur.app_code, usesAppCodeDomain: gate.cur.uses_app_code_domain, customDomain: gate.cur.custom_domain });
      invalidateAppHosts({ id: appId, slug: data.slug, appCode: data.app_code, usesAppCodeDomain: data.uses_app_code_domain, customDomain: domain });
      return customDomainView({ ...data, environment_code: gate.cur.environment_code });
    },

    async verifyAppCustomDomain(appId: string) {
      const gate = await this.authorizeCustomDomainWrite(appId);
      if (!gate) return null;
      const domain = gate.cur.custom_domain as string | null;
      const token = gate.cur.custom_domain_token as string | null;
      if (!domain || !token) {
        throw new ApiError(409, "no_custom_domain", "this app has no custom domain to verify");
      }

      const proven = await verifyDomainOwnership(domain, token);
      if (!proven) {
        // Retryable, and usually just propagation — so 409 with the record to
        // add, not a 400 that reads like the request was malformed.
        throw new ApiError(
          409,
          "dns_verification_failed",
          `no matching TXT record at ${verificationTxtName(domain)} yet; DNS may still be propagating`,
        );
      }

      const { data, error } = await gate.writer
        .from("apps")
        .update({ custom_domain_verified_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", appId)
        .select("id, slug, app_code, function_naming_mode, uses_app_code_domain, custom_domain, custom_domain_token, custom_domain_verified_at")
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      // Until this drops, the hostname is cached as "not an app" from the
      // requests made while it was still unverified.
      invalidateAppHosts({ id: appId, slug: data.slug, appCode: data.app_code, usesAppCodeDomain: data.uses_app_code_domain, customDomain: domain });
      return customDomainView({ ...data, environment_code: gate.cur.environment_code });
    },

    async deleteAppCustomDomain(appId: string) {
      const gate = await this.authorizeCustomDomainWrite(appId);
      if (!gate) return null;
      const { data, error } = await gate.writer
        .from("apps")
        .update({
          custom_domain: null,
          custom_domain_token: null,
          custom_domain_verified_at: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", appId)
        .select("id, slug, app_code, function_naming_mode, uses_app_code_domain, custom_domain, custom_domain_token, custom_domain_verified_at")
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      invalidateAppHosts({ id: appId, slug: gate.cur.slug, appCode: gate.cur.app_code, usesAppCodeDomain: gate.cur.uses_app_code_domain, customDomain: gate.cur.custom_domain });
      return customDomainView({ ...data, environment_code: gate.cur.environment_code });
    },

    // Who writes the deploy state. The creator uses their own token so RLS
    // stays a second gate; an `admin` grantee cannot, because
    // `apps_update_if_creator` turns their UPDATE into a zero-row match that
    // the conditional writes below read as a lost race. Same escalation as
    // updateApp and authorizeCustomDomainWrite. Only called after the caller
    // was resolved as `admin`.
    async appDeployWriter(app: { id: string }) {
      return (await this.isAppCreator(app))
        ? supabase
        : await serviceRoleClient("write authorized deployment state");
    },

    // An override can promote or demote a visible app member for this
    // environment only. The scoped RPC authorizes every read and transition.
    async deploymentTarget(appId: string) {
      const permission = this.appEnvironmentId
        ? await this.resolveAppCallerPermissionForApp({ id: appId })
        : await this.requireVisibleAppAdmin({ id: appId });
      if (!permission) throw new ApiError(404, "not_found", "App not found");
      const resolved = await resolveAuthorizedTarget(appId, this.appEnvironmentId, "write", permission.callerUserId);
      if (!resolved.ops && permission.level !== "admin" &&
          !(permission.level === "write" && this.appEnvironmentId && resolved.target.mode === "active" &&
            await canDirectDeploy(permission.callerUserId,appId,this.appEnvironmentId))) {
        throw new ApiError(403, "app_admin_required", "Application admin required");
      }
      return { ...resolved, permission, callerUserId: permission.callerUserId };
    },

    async preflightAppDeploy(appId: string, input: DeploySource & { declaration?: unknown; migrationIntent?: boolean }) {
      const { data: found, error } = await supabase.from("apps")
        .select("id, org_id, infra_profile, copy_infra_pinned, copy_deployment_pending, slug, app_code, function_naming_mode, fc_function_name, fc_endpoint, env_deployed_at, start_spec, provision_status, deployed_revision, fc_status, deploy_started_at, deploy_token, deploy_attempt_id")
        .eq("id", appId).maybeSingle();
      if (error) throw error;
      if (!found) return null;
      const { target: environment, ops, callerUserId } = await this.deploymentTarget(appId);
      const pilot = await pilotDeployment(input, environment, ops, this.appEnvironmentId);
      const existing = await withRepo(found);
      const scoped = await ops?.read(existing, false, true);
      // The B1 read projection still includes an expired reservation. Only
      // ignore it for this exact attempt. Begin rechecks under the DB lock.
      if (ops && ["reserved", "uploading", "awaiting_build", "building"].includes(scoped.state)) {
        const status = await releaseStatus(callerUserId, appId, environment.environmentId!);
        if (!status.attemptId || status.attemptId !== scoped.operation?.attemptId) {
          throw new ApiError(409, "deploy_in_progress", "Deployment attempt changed");
        }
        if (status.state === "expired") {
          existing.deploy_token = existing.deploy_started_at = null;
          existing.fc_status = "deploy_error";
        }
      }
      if (existing.copy_deployment_pending === true) {
        throw new ApiError(409, "app_copy_setup_required", "Confirm the copied app's access settings and environment before deployment.");
      }
      const sourcePin = ops || pilot ? requireSource(input, appId, environment.environmentId!,
        await this.resolveBuildSource({ appId, appEnvironmentId: environment.environmentId! })) : undefined;
      if (pilot && isContainerKind(parseAppDeployDeclaration(input.declaration).build.kind)) {
        throw new ApiError(409, "image_binding_conflict", "Pilot builds require a ZIP archive");
      }
      const pilotSource = pilot ? sourcePin : undefined;
      // Migrated null profiles belong to the original default account even
      // when no function has been deployed. Only new A1 apps use org placement.
      if (!ops && environment.mode === "active" && existing.function_naming_mode === "environment_code") {
        await placeFirstDeploy(existing);
      }
      verifyDeployLogs(await hydrateResources(existing, environment), existing);
      const target = appFunctionTargetFromRow(existing);
      validateAllocatedAppIdentity(existing);
      if (environment.mode === "legacy") await placeFirstDeploy(existing);
      appDeploymentOriginHost(target, existing.fc_endpoint, envFor(existing));
      if (existing.provision_status !== "ready") throw new ApiError(409, "app_not_ready", "app must be seeded before deploy");
      assertLifecycleAvailable(existing.fc_status);
      const progress = checkDeployInProgress({ fc_status: existing.fc_status, deploy_started_at: existing.deploy_started_at });
      if (progress === "blocked") throw new ApiError(409, "deploy_in_progress", "a deploy is already in progress");
      if (progress === "stale" && !ops) {
        // Any in-progress status, `deploying` included (app-deploy-reclaim.ts).
        const reclaimed = await reclaimStaleDeploy(
          supabaseReclaimStore(await serviceRoleClient("reclaim stale app deployment")), appId,
          { environmentId: environment.environmentId, fcStatus: existing.fc_status, deployStartedAt: existing.deploy_started_at, deployToken: existing.deploy_token },
        );
        if (reclaimed !== "reclaimed") throw new ApiError(409, "deploy_in_progress", "a deploy is already in progress");
        existing.deploy_token = null;
        existing.deploy_started_at = null;
        existing.fc_status = "deploy_error";
      }
      const revision = String(input?.revision ?? "");
      const hosted = forge.hostsRepo(existing);
      if (!ops && !pilot && !hosted && !revision.startsWith("sha256:")) {
        throw new ApiError(400, "validation_failed", "imported deploy requires a content digest");
      }
      if (hosted || ops || pilot) await forge.deployGuard(existing, "preflight", {
        revision, gitCommitSha: input.gitCommitSha, boundBranch: pilot ? input.sourcePin!.branch : ops ? scoped.branch ?? null : undefined,
      });
      validateAppOrigin({ ...target, slug: existing.slug }, existing.infra_profile);
      const info = await this.getAppRuntimeInfo(appId);
      if (!info) return null;
      assertNoUnexpectedOriginEntries(info.originSecurity);
      const result = checkAppDeployPreflight(appId, revision, input.declaration, info.currentDeployment,
        { pilotSource, region: info.deploymentContract.region, capabilities: info.capabilities,
          originSecurity: info.originSecurity, catalogComplete: info.sourceStatus.officialLayers.complete, migrationIntent: input.migrationIntent === true });
      if (existing.deploy_token && !isAppDeployPreflightExpired(existing.deploy_token)) {
        try {
          verifyAppDeployPreflight(existing.deploy_token, appId, revision, input.declaration, info.currentDeployment, pilotSource);
        } catch {
          throw new ApiError(409, "preflight_in_progress", "another approved preflight is still valid; retry after ten minutes");
        }
        if (ops) {
          if (!scoped.snapshot?.sourcePin) environmentUnavailable();
          requireSource(input, appId, environment.environmentId!, scoped.snapshot.sourcePin);
          if (scoped.state !== "reserved") throw new ApiError(409, "deploy_in_progress", "Upload already started");
          await ops.transition("assert", scoped.operation, { gitCommitSha: input.gitCommitSha });
        } else if (environment.environmentId) {
          await reserveEnvironmentDeploy(await serviceRoleClient("verify preflight reservation"),
            environment.environmentId, existing, existing.deploy_token, existing.deploy_attempt_id, callerUserId);
        }
        return { ...result, ...(sourcePin && { sourcePin }), ...(pilot && { deploymentKind: "pilot" }), token: existing.deploy_token, attemptId: existing.deploy_attempt_id ?? null };
      }
      const attemptId = randomUUID();
      if (ops) {
        // Never route a managed function back to a LATEST writer. The database
        // enforces sticky ownership and checks gateway conflicts under lock.
        const declaration = parseAppDeployDeclaration(input.declaration);
        const versioned = usesPrivateFcOrigin() && hosted && isHostedRepositoryId(sourcePin?.repositoryId) &&
          !isContainerKind(declaration.build.kind) && !declaration.start.healthCheckPath;
        await ops.beginEnvironmentOperation("deploy", scoped.revision, attemptId,
          { token: result.token, attemptId, revision, gitCommitSha: input.gitCommitSha, sourcePin }, versioned);
        return { ...result, attemptId, sourcePin };
      }
      if (environment.environmentId) {
        await reserveEnvironmentDeploy(await serviceRoleClient("reserve environment deployment"),
          environment.environmentId, existing, result.token, attemptId, callerUserId);
        return { ...result, attemptId, ...(pilot && { deploymentKind: "pilot", sourcePin }) };
      }
      const writer = await this.appDeployWriter(existing);
      let update = writer.from("apps").update({ deploy_token: result.token, deploy_attempt_id: attemptId }).eq("id", appId);
      update = existing.deploy_token === null || existing.deploy_token === undefined
        ? update.is("deploy_token", null) : update.eq("deploy_token", existing.deploy_token);
      update = existing.fc_status === null || existing.fc_status === undefined
        ? update.is("fc_status", null) : update.eq("fc_status", existing.fc_status);
      const { data: updated, error: updateError } = await update.select("id").maybeSingle();
      if (updateError) throw updateError;
      if (!updated) throw new ApiError(409, "deploy_in_progress", "app deploy state changed during preflight");
      return { ...result, attemptId };
    },

    async cancelAppDeployPreflight(appId: string, input: { deployToken?: string; attemptId?: string }) {
      if (typeof input?.deployToken !== "string" || !input.deployToken.trim()) {
        throw new ApiError(400, "validation_failed", "deployToken is required");
      }
      const { data: existing, error } = await supabase.from("apps")
        .select("id").eq("id", appId).maybeSingle();
      if (error) throw error;
      if (!existing) return null;
      const { ops } = await this.deploymentTarget(appId);
      if (ops) {
        const { operation } = await ops.read(existing, false, true);
        if (operation?.token !== input.deployToken || (input.attemptId !== undefined && operation.attemptId !== input.attemptId)) return { cancelled: false };
        return { cancelled: await ops.transition("cancel", operation) === true };
      }
      const admin = await serviceRoleClient("cancel app deployment preflight");
      const cancelled = await lifecycleRpc(admin, "cancel_app_deploy_preflight", { p_app_id: appId, p_token: input.deployToken });
      return { cancelled: cancelled === true };
    },

    async deployApp(appId: string, input: DeploySource & { declaration?: unknown; preflightToken?: string; useAppCodeDomain?: boolean }) {
      // Legacy imports may omit the SHA. An environment-bound deploy must pin the selected branch.
      const gitCommitSha = parseOptionalGitCommitSha(input?.gitCommitSha);
      // What the checkout declares, read by the daemon before it asked for a
      // deploy. It decides which handle this deploy carries — an OSS upload or
      // a registry to push an image to — so it has to arrive here, not at
      // finalize where the rest of the declaration does.
      if (input?.useAppCodeDomain !== undefined && typeof input.useAppCodeDomain !== "boolean") {
        throw new ApiError(400, "validation_failed", "useAppCodeDomain must be a boolean");
      }
      const declaration = parseAppDeployDeclaration(input?.declaration);
      const declaredBuildKind = declaration.build.kind;
      // Visibility + readiness gate. RLS on amux.apps returns nothing when the
      // app is not visible to the caller → surface null so the route 404s.
      const { data: found, error: selErr } = await supabase
        .from("apps")
        .select("id, infra_profile, copy_deployment_pending, slug, app_code, function_naming_mode, uses_app_code_domain, provision_status, runtime, auth_mode, fc_status, fc_function_name, fc_region, deploy_started_at, deploy_token, deployed_revision, deploy_attempt_id")
        .eq("id", appId)
        .maybeSingle();
      if (selErr) throw selErr;
      if (!found) return null;
      const { target: environment, ops } = await this.deploymentTarget(appId);
      const pilot = await pilotDeployment(input, environment, ops, this.appEnvironmentId, found.deploy_attempt_id ?? null);
      const existing = await withRepo(found);
      const scoped = await ops?.read(existing, false, true);
      if (existing.copy_deployment_pending === true) {
        throw new ApiError(409, "app_copy_setup_required", "Confirm the copied app's access settings and environment before deployment.");
      }
      if (!input?.preflightToken || existing.deploy_token !== input.preflightToken) {
        throw new ApiError(409, "preflight_mismatch", "preflight token does not match this app");
      }
      if (isAppDeployPreflightExpired(input.preflightToken)) throw new ApiError(409, "preflight_expired", "preflight expired; retry");
      const revision = String(input.revision ?? "");
      const hosted = forge.hostsRepo(existing);
      if (!ops && !pilot && !hosted && !revision.startsWith("sha256:")) {
        throw new ApiError(400, "validation_failed", "imported deploy requires its content digest");
      }
      if (pilot) {
        requireSource(input, appId, environment.environmentId!,
          await this.resolveBuildSource({ appId, appEnvironmentId: environment.environmentId! }));
      }
      if (hosted || ops || pilot) await forge.deployGuard(existing, "deploy", {
        revision, gitCommitSha, boundBranch: pilot ? input.sourcePin!.branch : ops ? scoped.branch ?? null : undefined,
      });
      if (ops) {
        if (scoped.snapshot?.fcRelease && (!usesPrivateFcOrigin() || isContainerKind(declaredBuildKind))) environmentUnavailable();
        if (!scoped.snapshot?.sourcePin || !input.attemptId || input.attemptId !== scoped.operation?.attemptId) {
          throw new ApiError(409, "preflight_mismatch", "Deployment attempt changed");
        }
        requireSource(input, appId, environment.environmentId!, scoped.snapshot.sourcePin);
      }
      if (existing.provision_status !== "ready") {
        throw new ApiError(409, "app_not_ready", "app must be seeded (provision_status=ready) before deploy");
      }
      const resources = await hydrateResources(existing, environment, isContainerKind(declaredBuildKind) ? null : existing.deploy_attempt_id, scoped?.operation);
      verifyDeployLogs(resources, existing);
      assertDeployAllowed({ id: existing.id, slug: existing.slug, appCode: existing.app_code,
          functionNamingMode: existing.function_naming_mode, environmentCode: existing.environment_code, usesAppCodeDomain: existing.uses_app_code_domain, auth_mode: existing.auth_mode, runtime: existing.runtime });
      const progress = checkDeployInProgress({
        fc_status: existing.fc_status,
        deploy_started_at: existing.deploy_started_at,
      });
      if (progress === "blocked") {
        throw new ApiError(409, "deploy_in_progress", "a deploy is already in progress");
      }
      resolveAppFunctionName({ ...appFunctionTargetFromRow(existing), fcFunctionName: existing.fc_function_name });
      validateAppOrigin({ ...appFunctionTargetFromRow(existing), slug: existing.slug }, existing.infra_profile);
      const info = await this.getAppRuntimeInfo(appId);
      if (!info) return null;
      assertNoUnexpectedOriginEntries(info.originSecurity);
      verifyAppDeployPreflight(input.preflightToken, appId, revision, declaration, info.currentDeployment, pilot ? input.sourcePin : undefined);
      if (progress === "stale") throw new ApiError(409, "deploy_in_progress", "stale deployment must be reconciled before starting; request a new preflight");
      const cloud = platformFor(existing);
      if (!cloud.startDeploy) throw deployUnavailable(cloud.deployUnavailableReason);
      const writer = await this.appDeployWriter(existing);
      const lifecycleAdmin = await serviceRoleClient("app deployment lifecycle");
      const stageOne = readStageOneManagementConfig();
      const scopedArchive = !isContainerKind(declaredBuildKind) && (environment.mode === "active" ||
        (!!stageOne && stageOneAppAllowed(stageOne, appId) && await registryDeploymentAllowed(lifecycleAdmin, stageOne, appId)));
      const archiveAttemptId = scopedArchive ? existing.deploy_attempt_id : undefined;
      if (scopedArchive && !archiveAttemptId) {
        throw new ApiError(409, "stage_one_deploy_attempt_required", "An App archive requires a current deploy preflight");
      }
      if (ops) await ops.transition("upload", scoped.operation, {
        archiveAttemptId, gitCommitSha, useAppCodeDomain: existing.uses_app_code_domain === true || input.useAppCodeDomain === true,
      });
      const lifecycle = ops ? { id: scoped.operation.operationId } : await lifecycleRpc(lifecycleAdmin, "begin_app_lifecycle", { p_app_id: appId, p_kind: "deploy", p_token: input.preflightToken });
      const deployToken = input.preflightToken;
      const deployStartedAt = new Date().toISOString();
      let recordingUpload = false;
      try {
        if (archiveAttemptId && !ops) {
          const { data, error } = await lifecycleAdmin.from("app_lifecycle_operations")
            .update({ snapshot: { ...lifecycle.snapshot, archiveAttemptId } })
            .eq("id", lifecycle.id).eq("app_id", appId).eq("token", deployToken).eq("status", "pending")
            .select("id").maybeSingle();
          if (error || !data) throw new ApiError(409, "stage_one_deploy_archive_conflict", "App archive attempt could not be reserved");
        }
        const fence = ops ? scoped.operation : operationFence(lifecycle, environment.environmentId);
        if (resources && String(fence?.generation) !== String(resources.generation)) environmentUnavailable();
        if (fence) await assertFence(fence, lifecycleAdmin);
        if (resources && archiveAttemptId) {
          if (!resources.artifactKey) environmentUnavailable();
          await pinStorage(existing, resources, "artifact", lifecycle.id);
        }
        if (ops) {
          if (!resources) environmentUnavailable();
          const prepared = await deploymentRelease(resources, ops, scoped.snapshot, target => this.resolveBuildSource(target))
            .prepare(scoped.operation);
          recordingUpload = true;
          const row = await ops.transition("uploaded", scoped.operation, {
            fc_function_name: resources.functionName, fc_region: resources.region,
          });
          return { ...(await this.presentApp({ ...row, environment_code: existing.environment_code })),
            ...prepared, deployToken, gitCommitSha, revision };
        }
        const r = await cloud.startDeploy({
          ...appFunctionTargetFromRow(existing),
          ...(resources ? { resources } : {}),
          appId,
          region: existing.fc_region || appsRegion(envFor(existing)),
          fcFunctionName: existing.fc_function_name,
          buildKind: declaredBuildKind,
          ...(archiveAttemptId ? { archiveAttemptId } : {}),
          gitCommitSha,
          // Only consulted when a function is first minted, so an app that has
          // already deployed keeps the name stored on its row.
          slug: existing.slug,
        });
        if (resources && (r.fcFunctionName !== resources.functionName || r.fcRegion !== resources.region)) environmentUnavailable();
        if (archiveAttemptId && r.ossObjectName !== (resources?.artifactKey ?? appOssObjectName(appId, archiveAttemptId))) {
          throw new ApiError(409, "stage_one_deploy_archive_conflict", "App archive upload did not match the reserved attempt");
        }
        let update = writer
          .from("apps")
          .update({
            fc_function_name: existing.fc_function_name || r.fcFunctionName,
            fc_region: existing.fc_region || r.fcRegion,
            fc_status: "awaiting_build",
            provision_error: null,
            deploy_token: deployToken,
            deploy_use_app_code_domain: existing.uses_app_code_domain === true || input?.useAppCodeDomain === true,
            deploy_started_at: deployStartedAt,
            // runtime and git_commit_sha are the last successful deployment.
            // The proposal travels in this response and is committed at finalize.
            updated_at: deployStartedAt,
          })
          .eq("id", appId).eq("deploy_token", input.preflightToken);
        update = existing.fc_status === null || existing.fc_status === undefined
          ? update.is("fc_status", null) : update.eq("fc_status", existing.fc_status);
        const { data: row, error: updErr } = await update.select(APP_COLUMNS).maybeSingle();
        if (updErr) throw updErr;
        if (!row) throw new ApiError(409, "deploy_in_progress", "app deploy state changed before upload handle was issued");
        return {
          ...(await this.presentApp({ ...row, environment_code: existing.environment_code })),
          // Exactly one of these is set — see startDeploy. The daemon branches
          // on which one it got.
          ...(pilot && { deploymentKind: "pilot", attemptId: existing.deploy_attempt_id, sourcePin: input.sourcePin }),
          ossObjectName: r.ossObjectName,
          presignedPut: r.presignedPut,
          image: r.image,
          deployToken,
          gitCommitSha,
          revision,
        };
      } catch (e: any) {
        if (ops) {
          if (recordingUpload) throw unknownRelease();
          await ops.transition("rejectUpload", scoped.operation);
          if (e instanceof ApiError) throw e;
          throw new ApiError(502, "deploy_failed", "Could not issue upload handle");
        }
        let failure = writer
          .from("apps")
          .update({
            fc_status: "deploy_error",
            provision_error: String(e?.message ?? e),
            deploy_use_app_code_domain: null,
            updated_at: new Date().toISOString(),
          })
          .eq("id", appId).eq("deploy_token", deployToken);
        failure = existing.fc_status == null ? failure.is("fc_status", null) : failure.eq("fc_status", existing.fc_status);
        failure = existing.deploy_started_at == null ? failure.is("deploy_started_at", null) : failure.eq("deploy_started_at", existing.deploy_started_at);
        const { error: failureError } = await failure;
        if (failureError) throw failureError;
        // The failure transition's trigger also completes the matching
        // non-flight lifecycle. A lost state claim must not release it.
        if (e?.code === "app_environment_unavailable") throw e;
        throw new ApiError(502, "deploy_failed", String(e?.message ?? e));
      }
    },

    async finalizeDeploy(
      appId: string,
      input: DeploySource & { buildProof?: BuildProof; deployToken: string; declaration?: unknown; image?: unknown; artifactVerification?: unknown; migrations?: unknown },
    ) {
      const stageOneConfig = readStageOneManagementConfig();
      const stageOne = stageOneConfig && stageOneAppAllowed(stageOneConfig, appId) ? stageOneConfig : null;
      // Arm cleanup only after matching the full attempt. Once claim has
      // been sent a lost response must never fail a possibly running deploy.
      let rejectBuild: (() => Promise<unknown>) | undefined;
      const finalize = async (verificationSignal?: AbortSignal, clearDeadline?: () => void) => {
        const gitCommitSha = parseOptionalGitCommitSha(input?.gitCommitSha);
        const declaration = parseAppDeployDeclaration(input?.declaration);
        // Invalid build outputs must leave the token reusable and the
        // operation unclaimed. No provider or credential writes have begun.
        const image = parseDeployedImage(input?.image, declaration);
        const migrations = parseAppMigrations(input?.migrations);
        const deployToken = parseDeployToken(input?.deployToken);
        // Visibility gate. RLS on amux.apps returns nothing when the app is not
        // visible to the caller → surface null so the route 404s.
        const { data: found, error: selErr } = await supabase
          .from("apps")
          .select("id, infra_profile, slug, app_code, function_naming_mode, uses_app_code_domain, deploy_use_app_code_domain, org_id, type, deployed_type, fc_function_name, fc_status, runtime, auth_mode, oauth_client_id, deploy_token, oss_bucket, custom_domain, custom_domain_verified_at, auth_audience, auth_scope, auth_rules, deployed_revision, deploy_attempt_id")
          .eq("id", appId)
          .maybeSingle();
        if (selErr) throw selErr;
        if (!found) return null;
        const { target: environment, ops, callerUserId } = await this.deploymentTarget(appId);
        const pilot = await pilotDeployment(input, environment, ops, this.appEnvironmentId, found.deploy_attempt_id ?? null);
        const existing = await withRepo(found);
        const scoped = await ops?.read(existing, false, true);
        // Stage One eligibility is not gateway enrollment. The database checks
        // actual gateway dependencies before granting the FC release path.
        if (scoped?.snapshot?.fcRelease === true) clearDeadline?.();
        if (ops && image && !immutableImageDigest(image)) {
          throw new ApiError(409, "image_binding_conflict", "This environment requires an immutable image digest");
        }
        if (pilot) {
          const pin = requireSource(input, appId, environment.environmentId!,
            await this.resolveBuildSource({ appId, appEnvironmentId: environment.environmentId! }));
          if (!input.buildProof) throw new ApiError(409, "artifact_conflict", "Missing pilot build evidence");
          checkBuildProof({ ...input, declaration: input.declaration, buildProof: input.buildProof }, pin, true);
        } else if (!ops && input.buildProof) environmentUnavailable();
        const requestHash = environment.environmentId ? finalizeRequestHash(input) : "";
        const presentPilot = async (row: any) => {
          if (row.id !== appId || row.deploy_attempt_id !== input.attemptId || row.fc_status !== "live") throw unknownRelease();
          return { ...await this.presentApp({ ...row, environment_code: existing.environment_code }),
            deploymentKind: "pilot", status: "live", appEnvironmentId: environment.environmentId,
            attemptId: input.attemptId, sourcePin: input.sourcePin };
        };
        const presentRelease = async (row: any, releaseId?: string) => {
          if (!input.attemptId || !input.buildProof || row.deploy_attempt_id !== input.attemptId ||
              row.fc_status !== "live") throw unknownRelease();
          const status = await releaseStatus(callerUserId, appId, environment.environmentId!);
          const receipt = verifiedReceipt(status, environment.environmentId!, input.attemptId,
            input.buildProof.artifactDigest, releaseId);
          return { ...await this.presentApp({ ...row, environment_code: row.environment_code ?? existing.environment_code }), ...receipt };
        };
        if (!existing.deploy_token || existing.deploy_token !== deployToken) {
          if (environment.environmentId && !existing.deploy_token) {
            const committed = ops ? await ops.rpc("replay", { token: deployToken, requestHash })
              : await lifecycleRpc(await serviceRoleClient("verify completed deployment"), "replay_environment_deploy", {
              p_app: appId, p_environment: environment.environmentId, p_token: deployToken, p_request_hash: requestHash,
            });
            if (committed && pilot) return presentPilot(committed);
            if (committed) return ops ? presentRelease(committed) : this.presentApp(committed);
          }
          throw new ApiError(409, "deploy_token_mismatch", "deployToken does not match the in-progress deploy");
        }
        if (ops) {
          if (!input.attemptId || input.attemptId !== scoped.operation?.attemptId || !scoped.snapshot?.sourcePin) {
            throw new ApiError(409, "deploy_token_mismatch", "Deployment attempt changed");
          }
          if (scoped.state === "deploying") {
            if (scoped.fcRequestHash && scoped.fcRequestHash !== requestHash)
              throw new ApiError(409, "fc_candidate_conflict", "Deployment request changed or busy");
            // Replay only the exact request. Never enter seal, claim, migration,
            // credential provisioning or the provider write path from here.
            if (scoped.snapshot.fcRelease === true && scoped.fcRequestHash === requestHash &&
                scoped.operation.token === deployToken && !image && forge.hostsRepo(existing)) {
              const f: OperationFence = scoped.operation;
              const authorize = async () => usesPrivateFcOrigin();
              if (!await authorize()) throw unknownRelease();
              const admin = await serviceRoleClient("reconcile FC deployment");
              const r = await hydrateResources(existing, environment, f.attemptId, f);
              if (!r || r.restoreOperationId || !["data_app", "static_web"].includes(existing.type)) throw unknownRelease();
              const env = envFor(existing);
              const compute = resolveAppPlatform(r.infraProfile).platform?.compute;
              const versions = compute?.fcVersions?.();
              const entry = compute?.ops({ originAuth: readAppsOriginAuthConfig(env) }).stableEntry?.({
                ...appFunctionTargetFromRow(existing), appId, slug: existing.slug,
                ...(r.initial === false && { originEnvironmentId: f.environmentId }),
              });
              if (!versions || !entry) throw unknownRelease();
              const outcome = await createFcReconciler({
                ops, requestHash, authorize, entry, versions,
                async verify(s) {
                  const { target, checksum, triggerId, endpoint } = s.entry;
                  const usesAppCodeDomain = existing.uses_app_code_domain === true || existing.deploy_use_app_code_domain === true;
                  const policy = deploymentPolicy(existing, r, usesAppCodeDomain);
                  if (s.kind !== "deploy" || !f.attemptId || target.accountId !== r.account || target.region !== r.region ||
                      target.functionName !== r.functionName || (r.functionId && r.functionId !== target.functionId) ||
                      policy.routingDigest !== s.entry.routingDigest || policy.login !== s.entry.login ||
                      (declaration.start.alwaysOn ? 1 : 0) !== s.entry.minInstances) throw unknownRelease();
                  const { desired, database } = await currentFcEnvironment(admin, r, {
                    ...existing, uses_app_code_domain: usesAppCodeDomain, start_spec: declaration.start, runtime: declaration.build.kind,
                  }, s.variables, policy.login);
                  const body = await verifyRecoveredCandidate({ admin, env, database }, desired,
                    { target, versionId: s.to }, f.attemptId, checksum, s.evidence, versions);
                  return {
                    functionBinding: { ...functionBinding(r, body), triggerId },
                    deployment: {
                      fc_status: "live", fc_endpoint: endpoint, uses_app_code_domain: usesAppCodeDomain,
                      deployed_revision: gitCommitSha, git_commit_sha: gitCommitSha, runtime: declaration.build.kind,
                      start_spec: declaration.start, artifact_verification: parseArtifactVerification(input.artifactVerification, String(input.revision)),
                      deployed_auth_mode: policy.login, deployed_type: existing.type,
                    },
                  };
                },
              }).reconcileFcOperation(f);
              if (outcome === "committed") {
                const row = await ops.rpc("replay", { token: deployToken, requestHash });
                invalidateAppHosts({ id: appId, slug: existing.slug, appCode: existing.app_code,
                  usesAppCodeDomain: row.uses_app_code_domain, customDomain: existing.custom_domain });
                return presentRelease(row);
              }
              throw Object.assign(new ApiError(409, "deploy_outcome_unknown",
                "Deployment remains locked. Check the original operation, access, version, stable alias and private trigger."),
                { providerOutcomeUnknown: true });
            }
            throw unknownRelease();
          }
          if (["awaiting_build", "building"].includes(scoped.state)) {
            rejectBuild = () => ops.transition("buildFailed", scoped.operation);
          }
          requireSource(input, appId, environment.environmentId!, scoped.snapshot.sourcePin);
        }
        const resources = await hydrateResources(existing, environment, isContainerKind(declaration.build.kind) ? null : existing.deploy_attempt_id, scoped?.operation);
        verifyDeployLogs(resources, existing);
        assertDeployAllowed({ id: existing.id, slug: existing.slug, appCode: existing.app_code,
          functionNamingMode: existing.function_naming_mode, environmentCode: existing.environment_code, usesAppCodeDomain: existing.uses_app_code_domain, auth_mode: existing.auth_mode, runtime: existing.runtime });
        if (!existing.fc_function_name) throw new ApiError(409, "not_deploying", "app has no function; call deploy first");
        if (!isLegalFcTransition(existing.fc_status, "deploying")) {
          throw new ApiError(409, "invalid_deploy_state", `cannot finalize from fc_status ${existing.fc_status}`);
        }
        const cloud = platformFor(existing);
        if (!cloud.finalizeDeploy) throw deployUnavailable(cloud.deployUnavailableReason);
        // The approved choice belongs to this token. Older in-flight attempts
        // may have no choice recorded; an already active app never reverts.
        const usesAppCodeDomain = existing.uses_app_code_domain === true || existing.deploy_use_app_code_domain === true;
        const revision = String(input?.revision ?? "");
        const artifactVerification = parseArtifactVerification(input?.artifactVerification, revision);
        resolveAppFunctionName({ ...appFunctionTargetFromRow(existing), fcFunctionName: existing.fc_function_name });
        validateAppOrigin({ ...appFunctionTargetFromRow(existing), slug: existing.slug }, existing.infra_profile);
        const info = await this.getAppRuntimeInfo(appId);
        if (!info) return null;
        assertNoUnexpectedOriginEntries(info.originSecurity);
        verifyAppDeployPreflight(deployToken, appId, revision, declaration, info.currentDeployment, pilot ? input.sourcePin : undefined);
        const forgeHosted = forge.hostsRepo(existing);
        if (forgeHosted || ops || pilot) await forge.deployGuard(existing, "finalize", {
          revision, gitCommitSha, boundBranch: pilot ? input.sourcePin!.branch : ops ? scoped.branch ?? null : undefined,
        });
        const writer = await this.appDeployWriter(existing);
        const lifecycleAdmin = await serviceRoleClient("app deployment lifecycle");
        let { data: lifecycle, error: lifecycleError } = ops
          ? { data: { id: scoped.operation.operationId, kind: "deploy", token: scoped.operation.token, snapshot: scoped.snapshot }, error: null }
          : await lifecycleAdmin.from("app_lifecycle_operations")
          .select(environment.environmentId ? "id, app_id, token, kind, status, snapshot, environment_id, generation" : "id, token, kind, status, snapshot").eq("app_id", appId).neq("status", "succeeded").maybeSingle();
        if (lifecycleError) throw lifecycleError;
        verificationSignal?.throwIfAborted();
        if (!lifecycle) lifecycle = await lifecycleRpc(lifecycleAdmin, "begin_app_lifecycle", { p_app_id: appId, p_kind: "deploy", p_token: deployToken });
        if (!lifecycle || lifecycle.kind !== "deploy" || lifecycle.token !== deployToken) throw new ApiError(409, "lifecycle_conflict", "this deploy no longer owns the app lifecycle");
        const fence = ops ? scoped.operation : operationFence(lifecycle, environment.environmentId);
        if (fence) await assertFence(fence, lifecycleAdmin);
        if (resources && String(fence?.generation) !== String(resources.generation)) environmentUnavailable();
        const release = ops ? await deploymentRelease(resources!, ops, scoped.snapshot,
          target => this.resolveBuildSource(target)).seal(scoped.operation, input) : undefined;
        if (resources && fence) await reserveDeployResources(existing, resources, fence, lifecycleAdmin);
        const commit = fence && environmentCommit(fence, deployToken, existing.deploy_attempt_id, revision, requestHash, ops);
        // This supersedes the feature's token-only claim: retain that token check
        // AND main's state/lifecycle checks before FC or storage mutation.
        verificationSignal?.throwIfAborted();
        if (ops || pilot) requireSource(input, appId, environment.environmentId!,
          await this.resolveBuildSource({ appId, appEnvironmentId: environment.environmentId! }));
        const versioned = !!ops && scoped.snapshot?.fcRelease === true;
        const legacyScopedApi = !!ops && !versioned && b1Enabled();
        const scopedApi = !!ops && !versioned && (legacyScopedApi || !!readApigConfig(process.env));
        let claimDispatched = false;
        const claimVersioned = async () => {
          if (!ops || !resources || !release || !forgeHosted || image || resources.restoreOperationId ||
              !usesPrivateFcOrigin() || !["data_app", "static_web"].includes(existing.type) ||
              !release.archiveEvidence || declaration.start.healthCheckPath) environmentUnavailable();
          const claim = fcClaim(existing, resources, usesAppCodeDomain, declaration, release, requestHash, revision, gitCommitSha);
          const { policy } = claim;
          if (resources.currentDeploymentId) {
            const mode = await ops.readFcMode(resources.environmentId);
            if (mode === "legacy") {
              const compute = resolveAppPlatform(resources.infraProfile).platform?.compute;
              const entry = compute?.ops({ originAuth: readAppsOriginAuthConfig(envFor(existing)) }).stableEntry?.({
                ...appFunctionTargetFromRow(existing), appId, slug: existing.slug,
                ...(resources.initial === false && { originEnvironmentId: resources.environmentId }),
              });
              if (!entry || !compute?.fcVersions || existing.runtime === "container") environmentUnavailable();
              const bound = await baselineEntry(resources, resources.currentDeploymentId, existing.fc_endpoint, entry);
              const adopted = await protectLatest({
                // B1 resolves the immutable A1 mapping under the deployment fence.
                // The current default and the client selection cannot grant this exception.
                initialBaseline: resources.initial === true,
                fence: scoped.operation, bound, policy, deploymentId: resources.currentDeploymentId,
                entry, versions: config => compute.fcVersions!(config),
                checkpoint: async (f, step, data) => {
                  claimDispatched = true;
                  const result = await ops.baseline(f, step, { ...claim, ...data });
                  // The original B1 claim now owns every subsequent external write.
                  // A later conflict must never abort it as a pre-claim build error.
                  rejectBuild = undefined;
                  return result;
                },
              });
              // The preflight snapshot predates the verified switch. From here
              // on read the qualified baseline, never a possibly newer LATEST.
              if (!resources.bindings.some(b => b.purpose === "trigger")) {
                const refreshed = await hydrateResources(existing, environment, existing.deploy_attempt_id, scoped.operation);
                if (!refreshed || refreshed.functionId !== resources.functionId ||
                    refreshed.currentDeploymentId !== resources.currentDeploymentId) environmentUnavailable();
                resources.bindings = refreshed.bindings;
              }
              const trigger = resources.bindings.find(b => b.purpose === "trigger");
              if (!trigger?.is_exclusive || trigger.external_id !== bound.triggerId) environmentUnavailable();
              trigger.evidence = { ...trigger.evidence, version: "stable", stableVersionId: adopted.fcCandidate.from };
              return adopted;
            }
            const trigger = resources.bindings.find(b => b.purpose === "trigger");
            existingFcEntry(resources, resources.currentDeploymentId, existing.fc_endpoint);
            if (mode !== "stable" || trigger?.evidence?.version !== "stable") environmentUnavailable();
          }
          claimDispatched = true;
          return ops.claimFc(scoped.operation, claim);
        };
        const claimRelease = async () => {
          try {
            const claim = versioned ? await claimVersioned() : await ops!.transition("claim", scoped.operation, {
              requestHash, revision, gitCommitSha, ...(scopedApi && { b1Enabled: true }),
            });
            rejectBuild = undefined;
            return claim;
          } catch (error) {
            // No RPC or cloud mutation was sent during baseline inspection.
            if (versioned && !claimDispatched) {
              throw new ApiError(409, "fc_baseline_unverified", "Cannot verify the existing FC entry before release");
            }
            // Only a definitive rollback permits a build failure transition.
            if (error instanceof ApiError && error.statusCode < 500) throw error;
            rejectBuild = undefined;
            throw unknownRelease();
          }
        };
        const { data: claimed, error: claimError } = ops
          ? { data: await claimRelease(), error: null }
          : await writer.from("apps")
          .update({ fc_status: "deploying", updated_at: new Date().toISOString() })
          .eq("id", appId).eq("deploy_token", deployToken).eq("fc_status", existing.fc_status)
          .select("id").maybeSingle();
        if (claimError) throw claimError;
        if (!claimed) throw new ApiError(409, "deploy_in_progress", "this deploy is already finalizing or its token changed");
        // Active claims set in_flight atomically in the transition trigger.
        if (!fence) {
          const { error: flightError } = await lifecycleAdmin.from("app_lifecycle_operations")
            .update({ in_flight: true, updated_at: new Date().toISOString() }).eq("id", lifecycle.id).neq("status", "succeeded");
          if (flightError) throw flightError;
        }
        let providerInvoked = false;
        try {
          verificationSignal?.throwIfAborted();
          const b1 = scopedApi
            ? await prepareB1Deployment(lifecycleAdmin, callerUserId, scoped.operation, requestHash, release!, resources!, legacyScopedApi)
            : undefined;
          const readEnrollment = async () => stageOne && !ops
            ? await readStageOneDeploymentEnrollment(lifecycleAdmin, stageOne, appId,
              forgeHosted ? gitCommitSha : revision.toLowerCase(), revision)
            : null;
          const enrollment = await readEnrollment();
          verificationSignal?.throwIfAborted();
          if (!enrollment) clearDeadline?.();
          if (enrollment && !existing.deploy_attempt_id) {
            throw new ApiError(409, "stage_one_deploy_attempt_required", "An enrolled App requires a current deploy preflight");
          }
          const archiveAttemptId = lifecycle.snapshot?.archiveAttemptId;
          if ((archiveAttemptId && archiveAttemptId !== existing.deploy_attempt_id) ||
            ((enrollment || fence) && !isContainerKind(declaration.build.kind) && !archiveAttemptId)) {
            throw new ApiError(409, "stage_one_deploy_archive_conflict", "App archive requires a new deployment reservation");
          }
          const deployedGitSha = enrollment && !forgeHosted ? null : gitCommitSha;
          const { deployment, gateway, r, owner, switched } = await applyDeployment({
            existing, resources, lifecycleAdmin, fence, ops, ownerFence: ops ? scoped.operation : undefined,
            versioned, claimed, requestHash, usesAppCodeDomain, release, declaration, migrations, image,
            deployedGitSha, artifactVerification, commit, forgeHosted, b1, enrollment, readEnrollment,
            stageOne: !!stageOne, archiveAttemptId, verificationSignal, onInvoke: () => { providerInvoked = true; },
          });
          let row;
          if (switched) {
            row = await ops.rpc("replay", { token: deployToken, requestHash });
          } else if (stageOne && enrollment) {
            row = await finishStageOneDeployment(commit ? commit.receiptClient(lifecycleAdmin) : lifecycleAdmin, {
              environmentId: stageOne.environmentId,
              appId,
              userId: callerUserId,
              operationId: lifecycle.id,
              token: deployToken,
              functionName: existing.fc_function_name,
              attemptId: existing.deploy_attempt_id,
              buildRevision: revision,
            }, enrollment, r.deploymentEvidence, deployment, async (attempt, evidence) => {
              const { data: receipt, error } = await lifecycleAdmin.from("app_api_stage_one_deploy_receipts")
                .select("operation_id").eq("operation_id", attempt.operationId).eq("attempt_id", attempt.attemptId)
                .eq("environment_id", attempt.environmentId).eq("app_id", appId).eq("app_revision", enrollment.appRevision)
                .eq("build_revision", attempt.buildRevision.toLowerCase()).eq("function_name", attempt.functionName)
                .eq("provider_function_id", evidence.functionId).eq("provider_deploy_marker", evidence.deployMarker)
                .eq("artifact_kind", evidence.artifactKind).eq("artifact_identity", evidence.artifactIdentity).maybeSingle();
              if (error || !receipt) return null;
              const { data, error: appError } = await supabase.from("apps").select(APP_COLUMNS)
                .eq("id", appId).eq("deploy_attempt_id", attempt.attemptId).eq("deployed_revision", enrollment.appRevision)
                .eq("fc_status", "live").eq("fc_function_name", attempt.functionName).eq("fc_endpoint", deployment.fc_endpoint)
                .is("deploy_token", null).maybeSingle();
              return appError ? null : data;
            });
          } else if (commit) {
            row = await commit.finish(lifecycleAdmin, deployment, gateway);
            if (owner && resources?.restoreOperationId) await activateEnvironmentLogin(lifecycleAdmin, owner);
          } else {
            const { data, error } = await writer.from("apps").update(deployment)
              .eq("id", appId).eq("deploy_token", deployToken)
              .select(APP_COLUMNS).maybeSingle();
            if (error) throw error;
            if (!data) throw new ApiError(409, "deploy_token_mismatch", "deployToken no longer owns the in-progress deploy");
            row = data;
            await lifecycleRpc(lifecycleAdmin, "finish_app_lifecycle", { p_operation_id: lifecycle.id, p_token: deployToken });
          }
          // The proxy caches fc_endpoint/fc_status per host.
          invalidateAppHosts({ id: appId, slug: existing.slug, appCode: existing.app_code, usesAppCodeDomain: row.uses_app_code_domain, customDomain: existing.custom_domain });
          // Best-effort sync of declared `views` in teamclu.app.json → amux.app_views (#2816).
          // Never fail a live deployment if the app_views migration has not been applied yet.
          if (Array.isArray(declaration.views)) {
            try {
              await syncAppViews(writer, appId, declaration.views);
            } catch (syncErr: any) {
              console.warn(`[apps] syncAppViews skipped for ${appId}: ${syncErr?.message ?? syncErr}`);
            }
          }
          if (release) {
            const result = await presentRelease(row, release.releaseId);
            return result;
          }
          if (pilot) return await presentPilot(row);
          return this.presentApp({ ...row, environment_code: existing.environment_code });
        } catch (e: any) {
          // This attempt can still commit. A deploy_error write would discard
          // the token needed to reconcile the surviving in-flight operation.
          verificationSignal?.throwIfAborted();
          // A conflicting retry does not own the original attempt's cleanup.
          if (ops && e instanceof ApiError && e.code === "fc_candidate_conflict") throw e;
          if (e?.providerOutcomeUnknown) throw ops ? unknownRelease() : e;
          if (commit) {
            // A successful provider write followed by a lost database response
            // needs reconciliation. Never convert it to a failed deployment.
            if (providerInvoked && e?.providerOutcome !== "not_written") throw ops ? unknownRelease() : unknownDeploymentOutcome();
            if (versioned) await ops!.fcSwitch(scoped.operation, "not_written", { requestHash, revision });
            else await commit.finish(lifecycleAdmin);
            if (e instanceof ApiError) throw e;
            throw new ApiError(502, "finalize_failed", "Deployment could not be confirmed");
          }
          await writer
            .from("apps")
            .update({
              fc_status: "deploy_error",
              provision_error: String(e?.message ?? e),
              deploy_use_app_code_domain: null,
              updated_at: new Date().toISOString(),
            })
            .eq("id", appId).eq("deploy_token", deployToken).eq("fc_status", "deploying");
          // If failure bookkeeping started before the response deadline, it
          // must finish the same operation. The App update can clear its token.
          if (!/timeout|timedout|etimedout|econnreset/i.test(String(e?.code ?? ""))) {
            await lifecycleRpc(lifecycleAdmin, "finish_app_lifecycle", { p_operation_id: lifecycle.id, p_token: deployToken });
          }
          if (e instanceof ApiError) throw e;
          throw new ApiError(502, "finalize_failed", String(e?.message ?? e));
        }
      };
      try {
        return await (stageOne ? withStageOneFinalizeDeadline(finalize) : finalize());
      } catch (error) {
        if (rejectBuild && error instanceof ApiError &&
            (error.statusCode < 500 || error.code === "artifact_unverified")) {
          await rejectBuild();
        }
        throw error;
      }
    },

    /**
     * Resolve an app for the data browser: visibility, permission tier, whether
     * it has a database at all, and which one.
     *
     * Returns null for "the caller cannot see this app" so the route 404s —
     * indistinguishable, on purpose, from the app not existing.
     */
    async resolveAppDataTarget(
      appId: string,
      required: "write" | "admin",
    ): Promise<{ scope?: ResourceTarget; target: AppDataTarget; infraProfile: string | null; callerUserId: string } | null> {
      const { data: app, error } = await supabase
        .from("apps")
        .select("id, slug, org_id, type, fc_endpoint, infra_profile, function_naming_mode")
        .eq("id", appId)
        .maybeSingle();
      if (error) throw error;
      if (!app) return null;

      const permission = await this.resolveAppCallerPermissionForApp(app);
      // `read` is not "read-only access to the data" — design §6 hides the
      // feature from that tier entirely, so it must not learn the app has one.
      if (!permission) return null;
      const scope = await serviceAccess(app, this.appEnvironmentId, permission, required, required === "admin");
      if (scope.level === "read") return null;
      if (required === "admin" && scope.level !== "admin") {
        throw new ApiError(403, "forbidden", "editing this app's data requires admin access");
      }

      // Two distinct 409s, not one 404: the control panel shows a different
      // sentence for each, and "not found" would be a third, wrong story.
      if (!needsDatabase(app.type)) {
        throw new ApiError(409, "app_has_no_database", "this app type has no database");
      }
      if (!app.fc_endpoint) {
        throw new ApiError(409, "app_not_deployed", "the database is created by the first deploy");
      }

      // NOT NULL since 20260924100000; the check stays for its clear 409.
      const orgId = app.org_id ?? null;
      if (!orgId) {
        throw new ApiError(409, "app_org_unknown", "this app is not associated with an org database");
      }

      const resources = scope.resources ?? await hydrateResources(app, scope.target);
      if (scope.resources) {
        const { bindings, currentDeploymentId, databasePin } = scope.resources;
        // verifiedResources has checked the exact names, instance, endpoint,
        // generation and uniqueness. A partial set is not a usable database.
        if (!currentDeploymentId || !databasePin || !bindings.some(b => b.purpose === "database") ||
            !bindings.some(b => b.purpose === "schema") || bindings.filter(b => b.purpose === "role").length !== 2) {
          environmentUnavailable();
        }
      }
      return {
        scope: scope.resources,
        target: { orgId, appId: app.id, slug: app.slug, ...(resources ? { resources } : {}) },
        infraProfile: app.infra_profile ?? null,
        callerUserId: permission.callerUserId,
      };
    },

    /** Shared guard: the ops facade is only present when FC has an admin URL. */
    requireAppData(infraProfile?: string | null) {
      const { appData, appDataUnavailableReason } = platformFor({ infra_profile: infraProfile });
      if (!appData) {
        throw new ApiError(
          503,
          "app_data_unavailable",
          appDataUnavailableReason
            ? `app data browsing is not configured: ${appDataUnavailableReason}`
            : "app data browsing is not configured",
        );
      }
      return appData;
    },

    async getAppRdsDiagnostics(appId: string, query: { from: unknown; to: unknown }) {
      const resolved = await this.resolveAppDataTarget(appId, "write");
      if (!resolved) return null;
      return getAppRdsEvidence(resolved.target, envFor({ infra_profile: resolved.infraProfile }), parseRdsWindow(query));
    },

    async listAppDataTables(appId: string) {
      const resolved = await this.resolveAppDataTarget(appId, "write");
      if (!resolved) return null;
      const ops = this.requireAppData(resolved.infraProfile);
      return { items: await runAppData(() => ops.listTables(resolved.target)) };
    },

    async runAppDataSql(appId: string, body: unknown): Promise<AppDataSqlResult | null> {
      const resolved = await this.resolveAppDataTarget(appId, "write");
      if (!resolved) return null;
      const input = parseAppDataSql(body);
      return runAuditedAppSql<AppDataSqlResult>(
        resolved.callerUserId, resolved.target.appId, input.mode,
        () => this.requireAppData(resolved.infraProfile).runSql(resolved.target, resolved.callerUserId, input),
        (result) => result.mode === "query" ? { rowCount: result.rows.length, truncated: result.truncated } : undefined,
      );
    },

    async cancelAppDataSql(appId: string, operationId: string) {
      const resolved = await this.resolveAppDataTarget(appId, "write");
      if (!resolved) return null;
      const id = parseAppDataSqlOperationId(operationId);
      return runAuditedAppSql(resolved.callerUserId, resolved.target.appId, "cancel", async () => {
        await this.requireAppData(resolved.infraProfile).cancelSql(resolved.target, resolved.callerUserId, id);
        return { accepted: true } as const;
      });
    },

    async getAppDataTableDetails(appId: string, table: string): Promise<AppDataTableDetails | null> {
      const resolved = await this.resolveAppDataTarget(appId, "write");
      if (!resolved) return null;
      if (typeof table !== "string" || !table.length || Buffer.byteLength(table) > 63 || table.includes("\0")) {
        throw new ApiError(400, "validation_failed", "table must be a PostgreSQL table name");
      }
      return runAuditedAppSql<AppDataTableDetails>(
        resolved.callerUserId, resolved.target.appId, "table_details",
        () => this.requireAppData(resolved.infraProfile).readTableDetails(resolved.target, table),
      );
    },

    async readAppDataRows(appId: string, table: string, query: any = {}) {
      const resolved = await this.resolveAppDataTarget(appId, "write");
      if (!resolved) return null;
      const ops = this.requireAppData(resolved.infraProfile);
      const cursor = serviceCursor(resolved.scope, "data/" + table);
      const page = await runAppData<ReadRowsResult>(() =>
        ops.readRows(resolved.target, {
          table,
          after: typeof query.after === "string" ? cursor.decode(query.after) : null,
          direction: query.direction === "desc" ? "desc" : "asc",
          filter: parseAppDataFilter(query),
          limit: parsePageLimit(query.limit),
        }),
      );
      return { ...page, nextCursor: cursor.encode(page.nextCursor) };
    },

    async insertAppDataRow(appId: string, table: string, body: any = {}) {
      const resolved = await this.resolveAppDataTarget(appId, "admin");
      if (!resolved) return null;
      const ops = this.requireAppData(resolved.infraProfile);
      const values = body?.values ?? {};
      if (!values || typeof values !== "object" || Array.isArray(values)) {
        throw new ApiError(400, "validation_failed", "values must be an object of column values");
      }
      const row = await runAppData(() => ops.insertRow(resolved.target, { table, values }));
      return { row };
    },

    async updateAppDataRow(appId: string, table: string, rowKey: string, body: any = {}) {
      const resolved = await this.resolveAppDataTarget(appId, "admin");
      if (!resolved) return null;
      const ops = this.requireAppData(resolved.infraProfile);
      const patch = body?.patch;
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw new ApiError(400, "validation_failed", "patch must be an object of column values");
      }
      const row = await runAppData(() =>
        ops.updateRow(resolved.target, { table, key: decodeRowKey(rowKey), patch }),
      );
      return { row };
    },

    async deleteAppDataRow(appId: string, table: string, rowKey: string) {
      const resolved = await this.resolveAppDataTarget(appId, "admin");
      if (!resolved) return null;
      const ops = this.requireAppData(resolved.infraProfile);
      await runAppData(() => ops.deleteRow(resolved.target, { table, key: decodeRowKey(rowKey) }));
      return { ok: true };
    },

    /**
     * What the deployed function itself printed, plus one row per request.
     *
     * Authorized like the data browser and for the same reason: an app's log
     * lines carry whatever it decided to print, which is its users' data. So
     * `read` gets the same 404 the feature gives a non-member, and the caller's
     * own permission on the app row is what decides — never the SLS credential,
     * which is one service account for every app on the deployment.
     *
     * The function name is read off the row rather than derived, so an app
     * deployed under an older naming scheme still finds its own logs; deriving
     * it is only the fallback for a row that predates the column.
     */
    async getAppRuntimeInfo(appId: string, language?: AppLanguage) {
      const { data: app, error } = await supabase
        .from("apps")
        .select("id, infra_profile, slug, app_code, function_naming_mode, type, fc_status, fc_endpoint, fc_function_name, fc_region, runtime, start_spec, artifact_verification, deployed_revision, env_deployed_at, updated_at, undeploy_operation")
        .eq("id", appId)
        .maybeSingle();
      if (error) throw error;
      if (!app) return null;

      const permission = await this.resolveAppCallerPermissionForApp(app);
      if (!permission) return null;
      const { target, ops } = await resolveAuthorizedTarget(appId, this.appEnvironmentId, "detail", permission.callerUserId);
      await ops?.read(app, true);
      const resources = await hydrateResources(app, target);

      validateAllocatedAppIdentity(app);
      appDeploymentOriginHost(appFunctionTargetFromRow(app), app.fc_endpoint, envFor(app));
      const region = app.fc_region || appsRegion(envFor(app));
      const cleanupAt = Date.parse(app.undeploy_operation?.updatedAt ?? "");
      const deployedAt = Date.parse(app.env_deployed_at ?? "");
      const completedUninstall = app.undeploy_operation?.status === "succeeded"
        && Number.isFinite(cleanupAt) && (!Number.isFinite(deployedAt) || cleanupAt >= deployedAt)
        && ["uninstalled", "awaiting_build", "building", "deploying", "deploy_error"].includes(app.fc_status);
      const offline = ["uninstalling", "uninstall_failed", "uninstalled"].includes(app.fc_status) ||
        (!!resources && !resources.currentDeploymentId && completedUninstall);
      // A failed later deploy may leave the last successful snapshot intact.
      const deployed = resources ? !!resources.currentDeploymentId || (offline && !!app.env_deployed_at)
        : app.fc_status === "live" || !!app.env_deployed_at || !!app.start_spec || !!app.fc_endpoint;
      const catalog = await readRuntimeCatalog(region, language);
      const sourceStatus: any = { ...catalog.sourceStatus,
        provider: { checkedAt: null, observedAt: null, complete: !deployed || offline, stale: false,
          errors: [], error: null, provenance: "Alibaba FC 2023-03-30 GetFunction" } };
      let currentDeployment: any = null;
      if (deployed) {
        currentDeployment = {
          runtime: app.runtime ?? null,
          startSpec: app.start_spec ?? null,
          commit: app.deployed_revision ?? null,
          artifactVerification: app.artifact_verification ?? null,
          deployedAt: app.env_deployed_at ?? null,
          functionName: app.fc_function_name ?? null,
          provider: null,
          ...(offline ? { serving: false, historical: true } : {}),
          ...(completedUninstall && offline ? { uninstallOperationId: app.undeploy_operation.id } : {}),
          drift: false,
          driftFields: [],
        };
        sourceStatus.provider.checkedAt = new Date().toISOString();
        if (offline) {
          // Retained successful configuration is history, not an active provider read.
        } else if (app.fc_function_name) {
          try {
            const raw = await readServingFunction(resources, app, region);
            if (resources) functionBinding(resources, raw);
            const provider = projectFunction(raw);
            currentDeployment.provider = provider;
            currentDeployment.driftFields = driftFields(app.start_spec, provider, region, app.runtime);
            currentDeployment.drift = currentDeployment.driftFields.length > 0;
            sourceStatus.provider.complete = true;
            sourceStatus.provider.observedAt = sourceStatus.provider.checkedAt;
          } catch (e) {
            if (resources && e instanceof ApiError) throw e;
            sourceStatus.provider.error = providerErrorCode(e);
            sourceStatus.provider.errors = [sourceStatus.provider.error];
            if (completedUninstall && sourceStatus.provider.error === "function_missing") {
              // A restoration may have partially created FC before failing.
              // Only a confirmed missing function can reuse removed-provider evidence.
              Object.assign(currentDeployment, { historical: true, serving: false,
                uninstallOperationId: app.undeploy_operation.id });
              sourceStatus.provider.complete = true;
            } else {
              currentDeployment.drift = sourceStatus.provider.error === "function_missing";
              if (currentDeployment.drift) currentDeployment.driftFields = ["providerFunction"];
            }
          }
        } else {
          sourceStatus.provider.error = "function_name_missing";
          sourceStatus.provider.errors = [sourceStatus.provider.error];
          currentDeployment.drift = true;
          currentDeployment.driftFields = ["providerFunction"];
        }
      }
      return {
        deploymentContract: {
          method: app.runtime === "container" ? "container" : "agent_build_to_fc_custom_runtime",
          target: { os: "linux", arch: "x86_64" },
          region,
          artifact: app.runtime === "container" ? "container_image" : "linux_x86_64_artifact",
          requiredDeclarationFields: app.runtime === "container"
            ? ["build.kind", "build.dockerfile", "start.port"]
            : ["build.kind", "build.output", "start.fcRuntime", "start.command", "start.args", "start.port", "start.layers"],
        },
        currentDeployment,
        originSecurity: projectOriginSecurity(await readAppOriginSecurity(app)),
        capabilities: catalog.candidates,
        observations: readRuntimeObservations(language),
        sourceStatus,
      };
    },

    async getAppFcObservability(appId: string, rawQuery: Parameters<typeof parseAppFcQuery>[0]) {
      const app = await appLogTargetRow(appId);
      if (!app) return null;
      const permission = await this.resolveAppCallerPermissionForApp(app);
      if (!permission) return null;
      const scope = await serviceAccess(app, this.appEnvironmentId, permission, "write");
      if (scope.level === "read") {
        throw new ApiError(403, "app_fc_forbidden", "reading FC telemetry requires write access to this app");
      }
      const resources = scope.resources ?? await hydrateResources(app, scope.target);

      const query = parseAppFcQuery(rawQuery);
      if (!app.fc_status || app.fc_status === "not_deployed" || (resources && !resources.bindings.some(b => b.purpose === "log"))) return appFcPage(query, "not_collected");
      const { appFcObservability, appLogDestination } = platformFor(app);
      if (!appFcObservability) {
        throw new ApiError(503, "app_fc_unavailable", "the app's SLS destination is unavailable");
      }
      await verifyLogDestination(resources, app);
      const functionName = logFunctionName(app);
      try {
        const page = await appFcObservability(functionName, query);
        if (page.status !== "no_data" || query.cursor || (resources && !resources.functionId)) return page;
        const provider = await readAppFunction(functionName, appsRegion(envFor(app)), app.infra_profile)
          .catch((error: unknown) => {
            // An uninstalled function can still have retained SLS records.
            if (providerErrorCode(error) === "function_missing") return null;
            throw error;
          });
        if (!provider) return page;
        const config = provider.logConfig;
        const enabled = query.kind === "invocations"
          ? config?.enableRequestMetrics !== false : config?.enableInstanceMetrics === true;
        if (!config?.project || !config.logstore || !enabled ||
            (appLogDestination && (config.project !== appLogDestination.project || config.logstore !== appLogDestination.logstore))) {
          return appFcPage(query, "not_collected");
        }
        return page;
      } catch (e: any) {
        if (e instanceof ApiError) throw e;
        const code = String(e?.code ?? "");
        const status = Number(e?.statusCode ?? e?.data?.statusCode);
        if (status === 401 || status === 403 || /Unauthorized|Forbidden|AccessDenied|NoPermission/i.test(code)) {
          throw new ApiError(403, "app_fc_provider_forbidden", "the provider denied access to FC telemetry");
        }
        if (/LogStoreNotExist|ProjectNotExist/i.test(code)) return appFcPage(query, "not_collected");
        if (/IndexConfigNotExist/i.test(code)) {
          throw new ApiError(503, "app_fc_unavailable", "the app's SLS logstore has no search index");
        }
        console.warn("[apps] FC telemetry read failed", code);
        throw new ApiError(502, "app_fc_failed", "could not read FC telemetry");
      }
    },

    async getAppLogs(appId: string, query: any = {}) {
      const app = await appLogTargetRow(appId);
      if (!app) return null;

      const permission = await this.resolveAppCallerPermissionForApp(app);
      if (!permission) return null;
      const scope = await serviceAccess(app, this.appEnvironmentId, permission, "write");
      if (scope.level === "read") return null;
      const resources = scope.resources ?? await hydrateResources(app, scope.target);
      const { appLogs, appLogsUnavailableReason } = platformFor(app);

      // Distinguishable from "no logs in that window", which is the answer that
      // sends someone looking for a bug that is not there.
      if (!app.fc_status || app.fc_status === "not_deployed" || (resources && !resources.bindings.some(b => b.purpose === "log"))) {
        throw new ApiError(
          409,
          "app_not_deployed",
          "this app has never been deployed, so it has no logs yet",
        );
      }
      if (!appLogs) {
        throw new ApiError(
          503,
          "app_logs_unavailable",
          appLogsUnavailableReason
            ? `app logs are not configured: ${appLogsUnavailableReason}`
            : "app logs are not configured",
        );
      }

      await verifyLogDestination(resources, app);
      const functionName = logFunctionName(app);
      try {
        return await appLogs({
          functionName,
          sinceMinutes: parseLogMinutes(query.sinceMinutes),
          limit: parseLogLimit(query.limit),
          kind: parseLogKind(query.kind),
          contains: parseLogText(query.contains),
          requestId: parseLogText(query.requestId),
        });
      } catch (e: any) {
        if (e instanceof ApiError) throw e;
        // A logstore that exists but has never received a row answers with a
        // 4xx rather than an empty page. That is "nothing yet", not a failure
        // the caller can act on.
        if (/LogStoreNotExist|IndexConfigNotExist|ProjectNotExist/i.test(String(e?.code ?? ""))) {
          return { items: [], truncated: false, from: null, to: null };
        }
        console.warn(`[apps] app log read failed: ${e?.code ?? e}`);
        throw new ApiError(502, "app_logs_failed", "could not read this app's logs");
      }
    },

    /**
     * Whether the caller created this app (by account, inside its org).
     *
     * Every caller uses this to pick the client for an `apps` UPDATE, so it
     * says exactly what `apps_update_if_creator` says — the platform's creator
     * test, `caller_app_access.is_creator` (20261126200000). Answering
     * "creator" where that policy says no would turn the write into a silent
     * zero-row match.
     */
    async isAppCreator(app: { id: string }): Promise<boolean> {
      await currentUserId();
      return (await callerAccess(app.id))?.isCreator === true;
    },

    /**
     * The caller's level on an app, from the platform model
     * (`amux.caller_app_access`, 20261126100000): creator, user grants, and
     * delegations (an agent acting for its owner) inside the app's org. Null
     * is no access.
     *
     * `inherited` is true when the level came through a delegation. The
     * callers that change who has access, or delete the app, refuse such a
     * caller (`assertNotInheritedFor`): those are the two things a delegate
     * never does on its principal's behalf (§6 Q1). `callerUserId` is the
     * account the platform records as having acted.
     */
    async resolveAppCallerPermissionForApp(app: { id: string }): Promise<{
      level: AppPermissionLevel;
      inherited: boolean;
      callerUserId: string;
    } | null> {
      const callerUserId = await currentUserId();
      const access = await callerAccess(app.id);
      if (!access) return null;
      return { level: access.level, inherited: access.delegated, callerUserId };
    },

    /** Call only after a caller-scoped app read has established visibility. */
    async requireVisibleAppAdmin(app: { id: string }) {
      const permission = await this.resolveAppCallerPermissionForApp(app);
      if (permission?.level !== "admin") {
        throw new ApiError(403, "app_admin_required",
          "This operation requires app admin access. Ask an app admin to grant access or perform the operation.");
      }
      return permission;
    },

    /**
     * Refuse a caller whose level on the app came from its owner. Changing
     * who has access and deleting the app stay with people and explicitly
     * granted actors.
     */
    assertNotInheritedFor(
      permission: { inherited?: boolean } | null,
      action: "manage_access" | "delete_app",
    ): void {
      if (!permission?.inherited) return;
      const what = action === "manage_access" ? "change who can access" : "delete";
      throw new ApiError(
        403,
        "inherited_access_not_allowed",
        `an agent cannot ${what} an app it reaches through its owner; ask a person with admin on the app`,
      );
    },

    /**
     * Authorize a write to an app's stored repo credential, and hand back the
     * client that can do it. Same gate as updateApp: `admin` on an app the
     * caller can already see, with the service role only for an admin grantee
     * that `apps_update_if_creator` would otherwise refuse.
     */
    async authorizeAppGitCredentialWrite(appId: string): Promise<{ cur: any; writer: any } | null> {
      const { data: found, error } = await supabase
        .from("apps")
        .select("id")
        .eq("id", appId)
        .maybeSingle();
      if (error) throw error;
      if (!found) return null;
      const cur = await withRepo(found);
      const permission = await this.resolveAppCallerPermissionForApp(cur);
      if (permission?.level !== "admin") return null;
      if (forge.hostsRepo(cur)) {
        throw new ApiError(
          409,
          "git_credential_not_applicable",
          "this app's repo is hosted by this deployment, which issues its own deploy keys",
        );
      }
      const callerIsCreator = await this.isAppCreator(cur);
      const writer = callerIsCreator
        ? supabase
        : await serviceRoleClient("write an app git credential authorized by an admin grant");
      return { cur, writer };
    },

    /**
     * Store (or replace) the token for an imported app's http(s) repo.
     *
     * The secret is written before anything names it, and deleted only after
     * nothing does (clearAppGitHttpsCredential), so an auth kind that says
     * `https_token` always has a secret behind it. The other order leaves a
     * window in which every fetch reads "no credential". The forge records
     * the auth kind on its repo record; `git_auth_kind` is written here too
     * until P3.4.
     */
    async setAppGitHttpsCredential(appId: string, input: unknown) {
      const gate = await this.authorizeAppGitCredentialWrite(appId);
      if (!gate) return null;
      const { authKind } = await forge.storeExternalCredential(gate.cur, input);
      const { data, error } = await gate.writer
        .from("apps")
        .update({ git_auth_kind: authKind, updated_at: new Date().toISOString() })
        .eq("id", appId)
        .select(APP_COLUMNS)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return this.presentApp(data);
    },

    /** Forget an imported app's stored token. Idempotent. */
    async clearAppGitHttpsCredential(appId: string) {
      const gate = await this.authorizeAppGitCredentialWrite(appId);
      if (!gate) return null;
      const { data, error } = await gate.writer
        .from("apps")
        .update({ git_auth_kind: null, updated_at: new Date().toISOString() })
        .eq("id", appId)
        .select(APP_COLUMNS)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      await forge.forgetExternalCredential(gate.cur);
      return this.presentApp(data);
    },

    /**
     * Default-branch HEAD on the app's Gitea repo.
     *
     * `compare` is opt-in because the deploy path calls this on every deploy
     * and only wants the sha: doing the extra /compare round trip there would
     * buy a number nothing reads. The panel asks for it; the deploy does not.
     */
    async getAppGitHead(appId: string, opts: { compare?: boolean } = {}) {
      const { data: found, error: selErr } = await supabase
        .from("apps")
        .select("id, deployed_revision")
        .eq("id", appId)
        .maybeSingle();
      if (selErr) throw selErr;
      if (!found) return null;
      const summary = (await environmentSummaries([found.id])).get(found.id);
      if (summary?.multiEnvironmentEnabledAt != null) {
        throw new ApiError(409, "app_environment_required", "Specify appEnvironmentId");
      }
      const existing = await withRepo(found);
      // Null for a repo this deployment does not host: "we cannot see the
      // branch" is a legitimate, permanent state for an imported app.
      return forge.repoHead(existing, { compare: opts.compare === true });
    },

    // --- App file storage (design 2026-09-09-app-storage-design) ---
    //
    // Every human-facing operation goes through resolveAppStorageAccess, which
    // is the ONLY place the three tiers are compared. The app's own path
    // (mintAppStorageCredentials) deliberately does not use it: an app is not a
    // member and has no permission level, it has a token.

    async resolveAppStorageAccess(appId: string, minLevel: AppPermissionLevel) {
      const { data: app, error } = await supabase
        .from("apps")
        .select(
          "id, infra_profile, function_naming_mode, oss_bucket, storage_bytes, storage_counted_at, storage_quota_bytes",
        )
        .eq("id", appId)
        .maybeSingle();
      if (error) throw error;
      if (!app) return null;
      const permission = await this.resolveAppCallerPermissionForApp(app);
      if (!permission) return null;
      const scope = await serviceAccess(app, this.appEnvironmentId, permission, minLevel, minLevel !== "read");
      if (!appLevelAtLeast(scope.level, minLevel)) return null;
      const resources = scope.resources ?? await hydrateResources(app, scope.target);
      if (scope.resources) {
        const ops = this.requireAppStorage(app);
        if (!scope.resources.bindings.some(b => b.purpose === "storage") || !ops.verifyBucket ||
            ops.bucketFor(app) !== scope.resources.fileBucket) environmentUnavailable();
        await ops.verifyBucket(scope.resources, "storage");
      } else if (resources) await pinStorage(app, resources, "storage", null);
      return { ...scope, app, resources };
    },

    /** 503 that names the missing variable rather than "not configured". */
    requireAppStorage(app: { infra_profile?: string | null } | null | undefined): AppStorageOps {
      const { appStorage, appStorageUnavailableReason } = platformFor(app);
      if (!appStorage) {
        throw new ApiError(
          503,
          "app_storage_unavailable",
          appStorageUnavailableReason || "app file storage is not configured",
        );
      }
      return appStorage;
    },

    async listAppFiles(
      appId: string,
      query: {
        prefix?: string | null;
        after?: string | null;
        limit?: number;
        /** "/" to browse one level; absent lists every key under the prefix. */
        delimiter?: string | null;
      } = {},
    ) {
      const access = await this.resolveAppStorageAccess(appId, "read");
      if (!access) return null;
      const ops = this.requireAppStorage(access.app);
      const bucket = ops.bucketFor(access.app);
      // A caller-supplied prefix filters WITHIN the app's own space; it is
      // appended to the app prefix and can never replace it.
      const sub = normalizeAppFolderPrefix(query.prefix);
      if (access.persist && sub) {
        try { appFileKey(appId, sub + "_", access.resources); }
        catch { throw new ApiError(400, "validation_failed", "Invalid folder"); }
      }
      const cursor = serviceCursor(access.persist ? access.resources : undefined, "files/" + sub);
      const page = await ops.list(bucket, `${appFilesPrefix(appId, access.resources)}${sub}`, {
        after: cursor.decode(query.after),
        limit: query.limit,
        delimiter: query.delimiter ?? null,
      });
      // Paths come back relative to the filtered prefix; re-attach the caller's
      // sub-prefix so what the client sees is always relative to the app root.
      const items = sub ? page.items.map((e) => ({ ...e, path: `${sub}${e.path}` })) : page.items;
      const folders = sub ? page.folders.map((f) => `${sub}${f}`) : page.folders;
      return {
        items,
        folders,
        nextCursor: cursor.encode(page.nextCursor),
        canWrite: access.level !== "read",
      };
    },

    /**
     * Delete everything under one folder.
     *
     * `write` and above, matching a single file's delete — a folder is not a
     * different kind of thing in an object store, it is a prefix, and someone
     * who may delete each of its files one at a time may delete them together.
     *
     * The empty prefix is REFUSED here: that is the whole app, and wiping the
     * app's storage is `purgeAppFiles`, which is admin-only and asks first.
     */
    async deleteAppFolder(appId: string, prefix: string) {
      const access = await this.resolveAppStorageAccess(appId, "write");
      if (!access) return null;
      const sub = normalizeAppFolderPrefix(prefix);
      if (!sub) {
        throw new ApiError(
          400,
          "validation_failed",
          "a folder prefix is required; use the purge endpoint to empty the whole app",
        );
      }
      const ops = this.requireAppStorage(access.app);
      if (access.persist) {
        try { appFileKey(appId, sub + "_", access.resources); }
        catch { throw new ApiError(400, "validation_failed", "Invalid folder"); }
      }
      const deleted = await ops.removePrefix(ops.bucketFor(access.app), `${appFilesPrefix(appId, access.resources)}${sub}`);
      return { deleted };
    },

    async getAppStorageUsage(appId: string) {
      const access = await this.resolveAppStorageAccess(appId, "read");
      if (!access) return null;
      const ops = this.requireAppStorage(access.app);
      const quotaBytes = access.app.storage_quota_bytes ?? ops.defaultQuotaBytes;
      return {
        bytes: access.app.storage_bytes ?? null,
        countedAt: access.app.storage_counted_at ?? null,
        quotaBytes,
        overQuota: isOverQuota(access.app.storage_bytes, quotaBytes),
      };
    },

    /**
     * Re-measure and persist. Called by the control panel on demand and by the
     * sweep; both write through the service role because `storage_bytes` is a
     * platform-owned fact and no RLS policy lets a member set it.
     */
    async refreshAppStorageUsage(appId: string) {
      const access = await this.resolveAppStorageAccess(appId, "read");
      if (!access) return null;
      const ops = this.requireAppStorage(access.app);
      const usage = await ops.measure(ops.bucketFor(access.app), appFilesPrefix(appId, access.resources));
      const countedAt = new Date().toISOString();
      const patch = { storage_bytes: usage.bytes, storage_counted_at: countedAt };
      if (access.persist) await access.persist(patch);
      else {
        const admin = await serviceRoleClient("record app storage usage");
        const { error } = await admin.from("apps").update(patch).eq("id", appId);
        if (error) throw error;
      }
      const quotaBytes = access.app.storage_quota_bytes ?? ops.defaultQuotaBytes;
      return {
        bytes: usage.bytes,
        objects: usage.objects,
        truncated: usage.truncated,
        countedAt,
        quotaBytes,
        overQuota: isOverQuota(usage.bytes, quotaBytes),
      };
    },

    async createAppFileUploadUrl(appId: string, input: { path: string; contentType?: string | null }) {
      const access = await this.resolveAppStorageAccess(appId, "write");
      if (!access) return null;
      const ops = this.requireAppStorage(access.app);
      const quotaBytes = access.app.storage_quota_bytes ?? ops.defaultQuotaBytes;
      if (isOverQuota(await usageForQuotaDecision(access.app, ops, quotaBytes, access.resources, access.persist), quotaBytes)) {
        throw new ApiError(409, "app_storage_quota_exceeded", "this app is over its storage quota");
      }
      let key: string;
      try {
        key = appFileKey(appId, input.path, access.resources);
      } catch (e) {
        throw new ApiError(400, "validation_failed", (e as Error).message);
      }
      const bucket = ops.bucketFor(access.app);
      return { url: await ops.signUpload(bucket, key, input.contentType ?? null), path: input.path, expiresIn: 900 };
    },

    async createAppFileDownloadUrl(appId: string, path: string) {
      const access = await this.resolveAppStorageAccess(appId, "read");
      if (!access) return null;
      const ops = this.requireAppStorage(access.app);
      let key: string;
      try {
        key = appFileKey(appId, path, access.resources);
      } catch (e) {
        throw new ApiError(400, "validation_failed", (e as Error).message);
      }
      const bucket = ops.bucketFor(access.app);
      const head = await ops.head(bucket, key);
      if (!head) throw new ApiError(404, "not_found", "no such file");
      return {
        url: await ops.signDownload(bucket, key, path.split("/").pop() ?? null),
        size: head.size,
        contentType: head.contentType,
        expiresIn: 900,
      };
    },

    async deleteAppFile(appId: string, path: string) {
      const access = await this.resolveAppStorageAccess(appId, "write");
      if (!access) return null;
      const ops = this.requireAppStorage(access.app);
      let key: string;
      try {
        key = appFileKey(appId, path, access.resources);
      } catch (e) {
        throw new ApiError(400, "validation_failed", (e as Error).message);
      }
      await ops.remove(ops.bucketFor(access.app), key);
      return { ok: true as const };
    },

    /**
     * Delete everything the app has stored. `admin` only, and it is the one
     * storage operation that is not reversible - the design keeps files when an
     * app is DELETED precisely because we have no backup, so the deliberate
     * version of that action has to sit behind the highest tier.
     */
    async purgeAppFiles(appId: string) {
      const access = await this.resolveAppStorageAccess(appId, "admin");
      if (!access) return null;
      const ops = this.requireAppStorage(access.app);
      const deleted = await ops.removePrefix(ops.bucketFor(access.app), appFilesPrefix(appId, access.resources));
      const patch = { storage_bytes: 0, storage_counted_at: new Date().toISOString() };
      if (access.persist) await access.persist(patch);
      else {
        const admin = await serviceRoleClient("reset app storage usage");
        const { error } = await admin.from("apps").update(patch).eq("id", appId);
        if (error) throw error;
      }
      return { deleted };
    },

    async setAppStorageQuota(appId: string, quotaBytes: number | null) {
      const access = await this.resolveAppStorageAccess(appId, "admin");
      if (!access) return null;
      if (quotaBytes != null && (!Number.isFinite(quotaBytes) || quotaBytes < 0)) {
        throw new ApiError(400, "validation_failed", "quotaBytes must be a non-negative number or null");
      }
      const patch = { storage_quota_bytes: quotaBytes == null ? null : Math.floor(quotaBytes) };
      if (access.persist) await access.persist(patch);
      else {
        const admin = await serviceRoleClient("set app storage quota");
        const { error } = await admin.from("apps").update(patch).eq("id", appId);
        if (error) throw error;
      }
      const ops = this.requireAppStorage(access.app);
      return { quotaBytes: quotaBytes == null ? ops.defaultQuotaBytes : Math.floor(quotaBytes) };
    },

    /**
     * The app's own path. Runs on a service-role repository behind
     * `auth: "app-token"`, which authenticates NOTHING - this method is the
     * whole gate, so it must stay boring: constant-time compare, one failure
     * shape, no token in any error or log.
     */
    async mintAppStorageCredentials(appId: string, token: string, appEnvironmentId?: string) {
      const admin = await serviceRoleClient("mint app storage credentials");
      const identity = await runtimeIdentity(admin, appId, APP_STORAGE_TOKEN_KIND, token, appEnvironmentId);
      if (!identity) return null;
      const { data: app, error } = await admin
        .from("apps")
        .select("id, infra_profile, function_naming_mode, oss_bucket, storage_bytes, storage_quota_bytes")
        .eq("id", appId)
        .maybeSingle();
      if (error) throw error;
      if (!app) return null;
      if (identity.multi) {
        // Never reserve resources or update the shared usage cache here.
        const resources = await resourceTarget({appId, mode:"active", environmentId:identity.environmentId!}, null, admin);
        if (!resources.currentDeploymentId || !resources.bindings.some(b => b.purpose === "storage") ||
            resources.infraProfile !== app.infra_profile) environmentUnavailable();
        app.function_naming_mode = resources.functionNamingMode;
        const ops = this.requireAppStorage(app);
        if (ops.bucketFor(app) !== resources.fileBucket || !ops.verifyBucket) environmentUnavailable();
        await ops.verifyBucket(resources, "storage");
        const quota = identity.quota ?? ops.defaultQuotaBytes;
        if (quota > 0 && isOverQuota((await ops.measure(resources.fileBucket, resources.filePrefix)).bytes, quota)) {
          throw new ApiError(409, "app_storage_quota_exceeded", "this app is over its storage quota");
        }
        const fresh = await runtimeIdentity(admin, appId, APP_STORAGE_TOKEN_KIND, token, appEnvironmentId);
        if (!fresh?.multi || fresh.environmentId !== resources.environmentId || fresh.quota !== identity.quota) return null;
        return {credentials: await ops.assume(app, undefined, resources)};
      }
      // Runtime tokens authenticate only their app. Never follow a caller's
      // environment parameter or either mutable default.
      const summary = (await environmentSummaries([app.id], admin)).get(app.id);
      const { data: mapping, error: mappingError } = summary ? await admin.from("app_environment_migrations")
        .select("app_id, initial_environment_id, phase").eq("app_id", app.id).maybeSingle() : { data: null, error: null };
      if (mappingError || (mapping && (mapping.app_id !== app.id || !["active", "shadow", "legacy"].includes(mapping.phase))) ||
          (!mapping && (summary?.defaultEnvironmentId || summary?.defaultWorkEnvironmentId || summary?.multiEnvironmentEnabledAt))) {
        environmentUnavailable();
      }
      const resources = await hydrateResources(app, mapping?.phase === "active"
        ? { appId: app.id, mode: "active", environmentId: mapping.initial_environment_id }
        : { appId: app.id, mode: "legacy", environmentId: null });
      if (identity.environmentId && resources?.environmentId !== identity.environmentId) environmentUnavailable();
      if (resources) {
        if (!resources.bindings.some(b => b.purpose === "storage")) environmentUnavailable();
        await pinStorage(app, resources, "storage", null);
      }
      const ops = this.requireAppStorage(app);
      const quotaBytes = app.storage_quota_bytes ?? ops.defaultQuotaBytes;
      if (isOverQuota(await usageForQuotaDecision(app, ops, quotaBytes, resources), quotaBytes)) {
        // 409 rather than 403: the app is who it says it is, it just has no
        // room. A 403 would send whoever debugs it hunting for a policy bug.
        throw new ApiError(409, "app_storage_quota_exceeded", "this app is over its storage quota");
      }
      const credentials = await ops.assume(app, undefined, resources);
      return { credentials };
    },



    // ─── App environment (design 2026-09-10-app-control-panel §9) ───────────
    //
    // Read is the `write` tier: the people who write the app's code are the
    // ones who need to know what its environment contains. Writing is `admin`,
    // like every other app mutation. A secret's value is never returned to
    // anyone, including the person who set it.

    /** The app row plus the caller's level, when it reaches `minLevel`. */
    async resolveAppEnvAccess(appId: string, minLevel: AppPermissionLevel) {
      const { data: app, error } = await supabase
        .from("apps")
        .select("id")
        .eq("id", appId)
        .maybeSingle();
      if (error) throw error;
      if (!app) return null;
      const permission = await this.resolveAppCallerPermissionForApp(app);
      if (!permission) return null;
      const allowed = appLevelAtLeast(permission.level, minLevel);
      if (!allowed && !this.appEnvironmentId) return null;
      const { ops, target } = await resolveAuthorizedTarget(appId, this.appEnvironmentId, minLevel === "admin" ? "write" : "detail",
        permission.callerUserId);
      if (!ops && !allowed) return null;
      return { app, ops, target, level: permission.level, callerUserId: permission.callerUserId };
    },

    async listAppEnv(appId: string) {
      const access = await this.resolveAppEnvAccess(appId, "write");
      if (!access) return null;
      if (access.ops) {
        const { items, canWrite } = await access.ops.rpc("list");
        return { items: items.map(mapAppEnvRow), canWrite };
      }
      // `ciphertext` is deliberately not selected. RLS is row-level, so this
      // reader could ask for it; not asking is what keeps a sealed value from
      // ever being one refactor away from a response body.
      const { data, error } = await supabase
        .from("app_env_vars")
        .select("key, is_secret, value, updated_at")
        .eq("app_id", appId)
        .order("key", { ascending: true });
      if (error) throw error;
      return {
        items: (data ?? []).map(mapAppEnvRow),
        // Carried in the list response the way listAppFiles carries it, so the
        // client learns what it may do without a second request.
        canWrite: access.level === "admin",
      };
    },

    async putAppEnv(appId: string, key: string, input: any) {
      const access = await this.resolveAppEnvAccess(appId, "admin");
      if (!access) return null;
      const name = parseEnvKey(key);
      const value = parseEnvValue(input?.value);
      const isSecret = Boolean(input?.isSecret);

      if (access.ops) return mapAppEnvRow(await access.ops.rpc("put", {
        key: name, is_secret: isSecret, value: isSecret ? null : value,
        ciphertext: isSecret ? "v2:" + sealAppSecret(variableScope(access.target.appId, access.target.environmentId!, name), value) : null,
      }));
      const admin = await serviceRoleClient("write app env");
      const { count, error: countErr } = await admin
        .from("app_env_vars")
        .select("key", { count: "exact", head: true })
        .eq("app_id", appId);
      if (countErr) throw countErr;
      const { data: existing, error: exErr } = await admin
        .from("app_env_vars")
        .select("key")
        .eq("app_id", appId)
        .eq("key", name)
        .maybeSingle();
      if (exErr) throw exErr;
      if (!existing && (count ?? 0) >= MAX_ENV_VARS_PER_APP) {
        throw new ApiError(
          400,
          "validation_failed",
          `an app can have at most ${MAX_ENV_VARS_PER_APP} environment variables`,
        );
      }

      const now = new Date().toISOString();
      const { data, error } = await admin
        .from("app_env_vars")
        .upsert(
          {
            app_id: appId,
            key: name,
            is_secret: isSecret,
            // Exactly one of the two, matching the table's check constraint.
            value: isSecret ? null : value,
            ciphertext: isSecret ? sealAppSecret(appEnvSecretKind(name), value) : null,
            // The account, not the legacy member column; the member column is
            // cleared so P2.1's trigger does not copy an older writer over it.
            updated_by_user_id: access.callerUserId,
            updated_by_member_id: null,
            updated_at: now,
          },
          { onConflict: "app_id,key" },
        )
        .select("key, is_secret, value, updated_at")
        .single();
      if (error) throw error;
      await touchAppEnv(admin, appId, now);
      return mapAppEnvRow(data);
    },

    async deleteAppEnv(appId: string, key: string) {
      const access = await this.resolveAppEnvAccess(appId, "admin");
      if (!access) return false;
      if (access.ops) return access.ops.rpc("delete", { key });
      const admin = await serviceRoleClient("delete app env");
      const { data, error } = await admin
        .from("app_env_vars")
        .delete()
        .eq("app_id", appId)
        // Not parseEnvKey: a reserved or malformed name cannot be WRITTEN, but a
        // row that already holds one must still be removable.
        .eq("key", key)
        .select("key");
      if (error) throw error;
      if ((data ?? []).length === 0) return false;
      // A delete changes the environment as much as a write does, so it moves
      // the app back into "needs a redeploy" too.
      await touchAppEnv(admin, appId, new Date().toISOString());
      return true;
    },

    // ─── App scheduled tasks (design 2026-09-10-app-control-panel §5) ────────
    //
    // Reads are open to anyone the app has named (RLS lets a `read` grantee
    // select); writes need `admin` and go through the service role, exactly
    // like the member-access grants above — the RLS manage policy is
    // creator-only and an admin grantee is not the creator.

    /** The one place a job's user-supplied fields are validated. */
    normalizeAppCronInput(input: any, existing: any = null) {
      const pick = (key: string, fallback: any) =>
        input[key] === undefined ? fallback : input[key];

      const name = String(pick("name", existing?.name) ?? "").trim();
      if (!name || name.length > 120) {
        throw new ApiError(400, "validation_failed", "name must be 1-120 characters");
      }

      const schedule = String(pick("schedule", existing?.schedule_expr) ?? "").trim();
      const timezone = String(pick("timezone", existing?.timezone) ?? "UTC").trim() || "UTC";
      assertTimeZone(timezone);
      parseCronExpression(schedule); // throws 400 on a bad expression

      const method = String(pick("method", existing?.method) ?? "GET").trim().toUpperCase();
      if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(method)) {
        throw new ApiError(400, "validation_failed", `method ${method} is not supported`);
      }

      let path = String(pick("path", existing?.path) ?? "/").trim();
      if (!path.startsWith("/")) {
        throw new ApiError(400, "validation_failed", 'path must start with "/"');
      }
      if (path.length > 512) {
        throw new ApiError(400, "validation_failed", "path is too long");
      }

      const rawHeaders = pick("headers", existing?.headers) ?? {};
      if (typeof rawHeaders !== "object" || rawHeaders === null || Array.isArray(rawHeaders)) {
        throw new ApiError(400, "validation_failed", "headers must be an object");
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (typeof v !== "string") {
          throw new ApiError(400, "validation_failed", `header ${k} must be a string`);
        }
        headers[k] = v;
      }
      if (Object.keys(headers).length > 20) {
        throw new ApiError(400, "validation_failed", "at most 20 headers");
      }

      const rawBody = pick("body", existing?.body);
      if (rawBody !== null && rawBody !== undefined && typeof rawBody !== "string") {
        throw new ApiError(400, "validation_failed", "body must be a string or null");
      }
      if (typeof rawBody === "string" && rawBody.length > 64 * 1024) {
        throw new ApiError(400, "validation_failed", "body is larger than 64 KiB");
      }

      const timeoutMs = Number(pick("timeoutMs", existing?.timeout_ms) ?? 30000);
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) {
        throw new ApiError(400, "validation_failed", "timeoutMs must be between 1000 and 60000");
      }

      const enabledRaw = pick("enabled", existing?.enabled ?? true);
      const enabled = enabledRaw === undefined ? true : Boolean(enabledRaw);

      return {
        name,
        enabled,
        schedule_expr: schedule,
        timezone,
        method,
        path,
        headers,
        body: rawBody ?? null,
        timeout_ms: timeoutMs,
        // A disabled job has no next fire. Recomputing it on enable is what
        // keeps a job that was off for a month from firing the instant it comes
        // back for every occurrence it missed.
        next_run_at: enabled ? computeNextRun(schedule, timezone, new Date())?.toISOString() ?? null : null,
      };
    },

    async listAppCronJobs(appId: string) {
      const { data: app, error: appErr } = await supabase
        .from("apps")
        .select("id")
        .eq("id", appId)
        .maybeSingle();
      if (appErr) throw appErr;
      if (!app) return null;
      const permission = await this.resolveAppCallerPermissionForApp(app);
      if (!permission) return null;
      const filter = await cronListFilter(app, this.appEnvironmentId, permission);
      const { data, error } = await filter(supabase
        .from("app_cron_jobs")
        .select("*")
        .eq("app_id", appId))
        .order("created_at", { ascending: true });
      if (error) throw error;
      return (data ?? []).map(mapAppCronJobRow);
    },

    /** admin on this app, or null. The gate for every cron write. */
    async resolveAppCronManager(appId: string) {
      const { data: app, error } = await supabase
        .from("apps")
        .select("id")
        .eq("id", appId)
        .maybeSingle();
      if (error) throw error;
      if (!app) return null;
      const permission = await this.resolveAppCallerPermissionForApp(app);
      if (!permission) return null;
      const scope = await serviceAccess(app, this.appEnvironmentId, permission, "admin", true);
      if (scope.level !== "admin") return null;
      return { callerUserId: permission.callerUserId, id: scope.resources?.environmentId };
    },

    async createAppCronJob(appId: string, input: any) {
      const manager = await this.resolveAppCronManager(appId);
      if (!manager) return null;
      const fields = this.normalizeAppCronInput(input ?? {});

      const admin = await serviceRoleClient("create app cron job");
      if (manager.id) {
        return mapAppCronJobRow(await manageEnvironmentCron(admin, manager, appId, null, "create", fields));
      }
      const { count, error: countErr } = await admin
        .from("app_cron_jobs")
        .select("id", { count: "exact", head: true })
        .eq("app_id", appId);
      if (countErr) throw countErr;
      // A ceiling rather than a rate limit: 20 jobs on a one-minute floor is
      // already 20 requests a minute against one function, and anything past
      // that is a workload the app should be scheduling internally.
      if ((count ?? 0) >= 20) {
        throw new ApiError(400, "validation_failed", "an app can have at most 20 scheduled tasks");
      }

      const { data, error } = await admin
        .from("app_cron_jobs")
        .insert({ ...fields, app_id: appId, created_by_user_id: manager.callerUserId })
        .select("*")
        .single();
      if (error) throw error;
      return mapAppCronJobRow(data);
    },

    async updateAppCronJob(appId: string, jobId: string, patch: any) {
      const manager = await this.resolveAppCronManager(appId);
      if (!manager) return null;

      const admin = await serviceRoleClient("update app cron job");
      const { data: existing, error: selErr } = await restrictJob(admin
        .from("app_cron_jobs")
        .select("*")
        .eq("id", jobId)
        .eq("app_id", appId), manager.id)
        .maybeSingle();
      if (selErr) throw selErr;
      if (!existing) return null;

      const fields = this.normalizeAppCronInput(patch ?? {}, existing);
      if (manager.id) {
        const row = await manageEnvironmentCron(admin, manager, appId, jobId, "update", {
          ...fields, updated_at: existing.updated_at,
        });
        return mapAppCronJobRow(row);
      }
      const { data, error } = await admin
        .from("app_cron_jobs")
        .update({ ...fields, updated_at: new Date().toISOString() })
        .eq("id", jobId)
        .eq("app_id", appId)
        .select("*")
        .single();
      if (error) throw error;
      return mapAppCronJobRow(data);
    },

    async deleteAppCronJob(appId: string, jobId: string) {
      const manager = await this.resolveAppCronManager(appId);
      if (!manager) return false;
      const admin = await serviceRoleClient("delete app cron job");
      if (manager.id) return !!(await manageEnvironmentCron(admin, manager, appId, jobId, "delete", null));
      const { data, error } = await admin
        .from("app_cron_jobs")
        .delete()
        .eq("id", jobId)
        .eq("app_id", appId)
        .select("id");
      if (error) throw error;
      return (data ?? []).length > 0;
    },

    /**
     * Fire a job right now, without touching its schedule.
     *
     * `next_run_at` is deliberately left alone: "run it now" is a test, and
     * moving the schedule because someone pressed a button would make the next
     * scheduled run happen at a time nobody chose.
     */
    async runAppCronJobNow(appId: string, jobId: string) {
      const manager = await this.resolveAppCronManager(appId);
      if (!manager) return null;
      const admin = await serviceRoleClient("run app cron job");
      const { data: job, error } = await restrictJob(admin
        .from("app_cron_jobs")
        .select(CRON_JOB_COLUMNS)
        .eq("id", jobId)
        .eq("app_id", appId), manager.id)
        .maybeSingle();
      if (error) throw error;
      if (!job) return null;
      return executeAppCronJob(admin, job, { userId: manager.callerUserId });
    },

    async listAppCronRuns(appId: string, jobId: string, limit = 20) {
      const { data: app, error: appErr } = await supabase
        .from("apps")
        .select("id")
        .eq("id", appId)
        .maybeSingle();
      if (appErr) throw appErr;
      if (!app) return null;
      const permission = await this.resolveAppCallerPermissionForApp(app);
      if (!permission) return null;
      const filter = await cronListFilter(app, this.appEnvironmentId, permission);
      const { data, error } = await filter(supabase
        .from("app_cron_runs")
        .select("id, job_id, started_at, finished_at, status, response_status, duration_ms, error")
        .eq("app_id", appId))
        .eq("job_id", jobId)
        .order("started_at", { ascending: false })
        .limit(Math.min(Math.max(limit, 1), 100));
      if (error) throw error;
      return (data ?? []).map(mapAppCronRunRow);
    },

    async undeployApp(appId: string) {
      const { data: app, error } = await supabase.from("apps").select(APP_COLUMNS).eq("id", appId).maybeSingle();
      if (error) throw error;
      if (!app) return null;
      const permission = await this.resolveAppCallerPermissionForApp(app);
      if (!permission) return null;
      const { target, ops, summary } = await resolveAuthorizedTarget(appId, this.appEnvironmentId, "write", permission.callerUserId);
      if (ops) {
        const current = await ops.read(app);
        if (!["uninstalling", "uninstall_failed", "uninstalled"].includes(app.fc_status) || current.operation?.attemptId) {
          // A stale pre-FC attempt can be reclaimed during admission. Check
          // any still-serving deployment even if its projection says building.
          let managed = false;
          if (app.fc_status !== "not_deployed") {
            const resources = await hydrateResources(app, target);
            managed = !!resources?.bindings.some(b => b.purpose === "trigger" && b.evidence?.version === "stable");
            if (resources?.databasePin && resources.currentDeploymentId) await checkEnvironmentSuspension({
              appId: resources.appId, orgId: resources.orgId, resources, slug: app.slug,
            }, envFor(app));
          }
          const fence = await ops.beginEnvironmentOperation("undeploy", current.revision, randomUUID(), undefined, managed);
          await ops.read(app);
          if (app.undeploy_operation?.id !== fence.operationId) environmentUnavailable();
        }
        if (!app.undeploy_operation || app.undeploy_operation.appId !== app.id) environmentUnavailable();
        const [fields] = await tenantFactory(this).fields([app]);
        return { app: { ...appView(await withRepo(app)), ...fields, canManageDeployment: true }, operation: app.undeploy_operation };
      }
      if (summary?.multiEnvironmentEnabledAt) environmentUnavailable();
      if (permission.level !== "admin") return null;
      await hydrateResources(app, target);
      validateAllocatedAppIdentity(app, true);
      const originDomain = appDeploymentOriginHost(appFunctionTargetFromRow(app), app.fc_endpoint, envFor(app));
      const admin = await serviceRoleClient("app deployment lifecycle");
      // An abandoned deploy would otherwise hold the lock against uninstall
      // forever. Not stale, or still live: begin_app_lifecycle refuses below.
      await reclaimStaleDeploy(supabaseReclaimStore(admin), appId,
        { environmentId: target.environmentId, fcStatus: app.fc_status, deployStartedAt: app.deploy_started_at, deployToken: app.deploy_token });
      const operation = await lifecycleRpc(admin, "begin_app_lifecycle", { p_app_id: appId, p_kind: "undeploy", p_token: null, p_origin_domain: originDomain });
      if (!operation) throw new ApiError(409, "not_deployed", "app has no deployment to uninstall");
      invalidateAppHosts({ id: appId, slug: app.slug, appCode: app.app_code, usesAppCodeDomain: app.uses_app_code_domain, customDomain: app.custom_domain });
      return { app: await this.getApp(appId), operation: operationView(operation) };
    },

    async recycleApp(request: import("../../repository-contract.js").RecycleRequest) {
      const receipt = await recycleBatch(host, request);
      if (!receipt) environmentUnavailable();
      return receipt;
    },

    async deleteApp(appId: string) {
      const { data: found, error: selErr } = await supabase
        .from("apps")
        .select(
          "id, org_id, infra_profile, slug, name, app_code, function_naming_mode, uses_app_code_domain, fc_status, fc_endpoint, env_deployed_at, start_spec, undeploy_operation, fc_function_name, auth_mode, oauth_client_id, custom_domain",
        )
        .eq("id", appId)
        .maybeSingle();
      if (selErr) throw selErr;
      if (!found) return false;
      // Keep single-environment deletion on its original authorization path.
      // A concurrent activation is rechecked below and by the lifecycle lock.
      if ((await environmentSummaries([found.id])).get(found.id)?.multiEnvironmentEnabledAt) {
        const receipt = await recycleBatch(host, {
          appId: found.id, appEnvironmentId: null, action: "delete",
        }, this.appEnvironmentId);
        if (!receipt) environmentUnavailable();
        return receipt;
      }
      const existing = await withRepo(found);

      const permission = await this.resolveAppCallerPermissionForApp(existing);
      if (!permission || permission.level !== "admin") return false;
      this.assertNotInheritedFor(permission, "delete_app");
      const { target: environment, summary } = await resolveAuthorizedTarget(appId, this.appEnvironmentId, "write");
      if (summary?.multiEnvironmentEnabledAt) environmentUnavailable();

      const assertUninstalled = (app: any) => {
        const neverDeployed = (app.fc_status == null || app.fc_status === "not_deployed")
          && !app.fc_endpoint && !app.env_deployed_at && !app.start_spec;
        const uninstalled = app.fc_status === "uninstalled"
          && app.undeploy_operation?.status === "succeeded";
        if (!neverDeployed && !uninstalled) {
          throw new ApiError(409, "app_uninstall_required", "Uninstall the deployment successfully before deleting this app.");
        }
      };
      await hydrateResources(existing, environment);
      validateAllocatedAppIdentity(existing);
      appDeploymentOriginHost(appFunctionTargetFromRow(existing), existing.fc_endpoint, envFor(existing));
      assertUninstalled(existing);

      const admin = await serviceRoleClient("delete app");
      const deletion = await lifecycleRpc(admin, "begin_app_lifecycle", { p_app_id: appId, p_kind: "delete", p_token: null });
      const { data: acquired, error: acquireError } = await admin.from("app_lifecycle_operations")
        .update({ status: "running", in_flight: true, updated_at: new Date().toISOString() })
        .eq("id", deletion.id).eq("status", "pending").eq("in_flight", false).select("id").maybeSingle();
      if (acquireError) throw acquireError;
      if (!acquired) throw new ApiError(409, "lifecycle_conflict", "app deletion already running");
      try {
      const fence = operationFence(deletion, environment.environmentId);
      if (fence) await assertFence(fence, admin);
      // Recheck under the lifecycle lock to prevent a concurrent deploy race.
      const { data: lockedApp, error: lockedError } = await admin.from("apps")
        .select("fc_status, fc_endpoint, env_deployed_at, start_spec, undeploy_operation, type, deployed_type, copy_deployment_pending")
        .eq("id", appId).maybeSingle();
      if (lockedError) throw lockedError;
      if (!lockedApp) throw new ApiError(404, "not_found", "app not found");
      assertUninstalled(lockedApp);
      // Repeat the archive sweep before discarding the lifecycle manifest.
      // An upload can have arrived after the uninstall completed.
      const resources = await hydrateResources(existing, environment);
      if (resources && (resources.functionId || fence?.generation !== resources.generation)) environmentUnavailable();
      await cleanupStagedAppArchives(admin, appId, AbortSignal.timeout(20_000), resources);
      // An uninstalled Legacy App can have a database without A1/A2 bindings.
      // A Copy can reserve a schema before its first deployment.
      const env = envFor(existing);
      const hadDeployment = lockedApp.fc_status === "uninstalled";
      const databaseApp = needsDatabase(lockedApp.type ?? "")
        || (lockedApp.deployed_type != null && needsDatabase(lockedApp.deployed_type));
      // Check the database even for a currently static App when configured:
      // changing App type can leave the old schema and role behind.
      if (resources?.databasePin || lockedApp.copy_deployment_pending
          || (hadDeployment && (databaseApp || readAppsAdminUrl(env)))) {
        if (fence) await assertFence(fence, admin);
        await retireAppDatabaseRoles({ orgId: existing.org_id, appId, slug: existing.slug, resources }, env);
      }
      const teardownInput = {
        appId,
        ...appFunctionTargetFromRow(existing),
        fcEndpoint: existing.fc_endpoint,
        fcFunctionName: existing.fc_function_name,
        authMode: existing.auth_mode,
        oauthClientId: existing.oauth_client_id,
        gitRemoteUrl: existing.git_remote_url,
      };
      const teardown: TeardownAppDeps = {
        // Explicit uninstall already removed deployment resources.
        releaseRepo: () => forge.releaseRepo(existing),
        deleteSecret: (kind) => deleteAppSecretSupabase(admin, appId, kind),
      };
      const { archivedRepoUrl } = await teardownAppResources(teardown, teardownInput);

      // What the tenant attached to the app (TeamClu: its workspace and
      // sessions, archived to point at wherever the code now lives).
      await tenantFactory(this).appDeleting(appId, { admin, archivedRepoUrl, remoteUrl: existing.git_remote_url ?? null });

      if (fence) await assertFence(fence, admin);
      const { error: delErr } = await admin.from("apps").delete().eq("id", appId);
      if (delErr) throw delErr;
      invalidateAppHosts({ id: appId, slug: existing.slug, appCode: existing.app_code, usesAppCodeDomain: existing.uses_app_code_domain, customDomain: existing.custom_domain });
      return true;
      } catch (error: any) {
        // A known failure can be retried. A transport failure remains fenced.
        const unknown = !!error?.providerOutcomeUnknown || /timeout|timedout|etimedout|econnreset/i.test(String(error?.code ?? ""));
        await admin.from("app_lifecycle_operations").update({ status: "failed", in_flight: unknown,
          error: unknown ? "Provider outcome unknown; operator reconciliation required." : "App deletion failed; retry deletion.",
          updated_at: new Date().toISOString() }).eq("id", deletion.id);
        throw error;
      }
    },
  };
  return repository satisfies AppDataSqlRepository & AppEnvironmentRepository;
}
