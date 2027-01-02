import { ORIGIN_KEY } from '../app-api/internal-variables.js';
import type { VersionRef } from "../app-environments/fc-state.js";
import type { VersionConfig } from "../app-platform/aliyun/versions.js";
import { validArchiveSource, type ZipArtifact } from "../app-environments/archive-evidence.js";
import { prepareScopedDeployment, ScopedWriteRejected, type ScopedDeploymentSource } from "../app-api/scoped-finalize.js";
import { environmentImageTag, immutableImageDigest } from "./apps-registry.js";
import { parseEnvKey } from "../app-env.js";
import { checkedPgNames, pgEndpoints } from "./pg-name.js";
import { checkedLogDestination } from "./app-logs.js";
import type { ResourceTarget } from "../app-environments/resources.js";
import { appSqlWorkbenchConfig, automaticWorkbenchPassword } from "./app-sql-reader-config.js";
import { resolveAppFunctionName, type FunctionNamingMode } from "../apps-function-identity.js";
import { appCurrentPublicUrl } from "../apps-public-host.js";
import { validateAppOrigin, projectOriginSecurity } from "./app-runtime-info.js";
import { usesPrivateFcOrigin, type OriginAuthConfig, type OriginTarget } from "../apps-origin-auth.js";
import { randomBytes } from "node:crypto";
import {
  provisionAppPostgres,
  readAppsAdminUrl,
  readAppsAppUrl,
  resolveAppConnectionString,
} from "./app-postgres.js";
import { runAppMigrations, type AppMigration } from "./app-migrations.js";
import { FunctionArchiveRejectedError, FunctionNotReadyError, FunctionWriteRejectedError, type FunctionDeployEvidence, type FunctionDeployVerifier } from "../app-platform/provider.js";
import {
  BUILD_KINDS,
  isContainerKind,
  type AppDeployDeclaration,
} from "./app-runtime-spec.js";
import { ApiError } from "../http-utils.js";
import { needsDatabase } from "../validation/app-type.js";

/** Git commit SHA — 7–40 lowercase/uppercase hex (short or full). */
export const GIT_COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

const DEPLOY_IN_PROGRESS = new Set(["awaiting_build", "building", "deploying"]);
export const STALE_DEPLOY_MS = 30 * 60 * 1000;
const STAGE_ONE_FINALIZE_BUDGET_MS = 45_000;

/** Bound the response independently of an SDK call that cannot be cancelled. */
export async function withStageOneFinalizeDeadline<T>(
  finalize: (signal: AbortSignal, clearDeadline: () => void) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const uncertain = Object.assign(
        new ApiError(503, "stage_one_deploy_outcome_unknown", "The deployment could not be confirmed before the request deadline"),
        { providerOutcomeUnknown: true },
      );
      reject(uncertain);
      controller.abort(uncertain);
    }, STAGE_ONE_FINALIZE_BUDGET_MS);
  });
  const clearDeadline = () => clearTimeout(timer);
  try {
    return await Promise.race([finalize(controller.signal, clearDeadline), deadline]);
  } finally {
    clearDeadline();
  }
}

export function parseGitCommitSha(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ApiError(400, "validation_failed", "gitCommitSha must be a string");
  }
  const sha = raw.trim();
  if (!GIT_COMMIT_SHA_RE.test(sha)) {
    throw new ApiError(400, "validation_failed", "gitCommitSha must be 7–40 hexadecimal characters");
  }
  return sha.toLowerCase();
}

/**
 * {@link parseGitCommitSha} where an absent value is allowed.
 *
 * An app imported from someone else's repo has no Gitea repo and no credential
 * for the origin it came from, so its deploy builds the workdir as it sits and
 * has no forge commit to pin itself to.
 */
export function parseOptionalGitCommitSha(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string" && !raw.trim()) return null;
  return parseGitCommitSha(raw);
}

/**
 * The image reference a container deploy finished with.
 *
 * Required for a container app and refused for any other: an archive deploy
 * that carried an image would be a client sending the result of a different
 * build, and pointing a function at it is how the wrong code goes live.
 */
export function parseDeployedImage(
  raw: unknown,
  declaration: AppDeployDeclaration,
): string | undefined {
  const image = typeof raw === "string" ? raw.trim() : "";
  if (!isContainerKind(declaration.build.kind)) {
    if (image) {
      throw new ApiError(400, "validation_failed", "image is only accepted for a container runtime");
    }
    return undefined;
  }
  if (!image) {
    throw new ApiError(400, "validation_failed", "a container deploy must finalize with its image");
  }
  return image;
}

export function parseDeployToken(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new ApiError(400, "validation_failed", "deployToken is required");
  }
  return raw.trim();
}

/** The selected daemon's build check, bound to the exact artifact revision. */
export function parseArtifactVerification(raw: unknown, revision: string) {
  if (raw === undefined || raw === null) return null; // Older clients leave no evidence.
  const value = raw as Record<string, unknown>;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || value.status !== "checked" || value.target !== "Linux/x86_64"
    || value.revision !== revision || !Array.isArray(value.unknownFiles)
    || value.unknownFiles.length !== 0
    || typeof value.hostOs !== "string" || typeof value.hostArch !== "string") {
    throw new ApiError(400, "artifact_verification_unknown", "artifact verification must be checked for the finalized Linux/x86_64 revision");
  }
  return {
    status: "checked", revision, target: "Linux/x86_64",
    hostOs: value.hostOs, hostArch: value.hostArch, unknownFiles: [],
  };
}

type DeployGateRow = {
  functionNamingMode?: FunctionNamingMode;
  environmentCode?: string | null;
  appCode?: string | null;
  usesAppCodeDomain?: boolean;
  id: string;
  slug: string;
  runtime?: string | null;
  authMode?: string | null;
  auth_mode?: string | null;
};

function authModeOf(row: DeployGateRow): string {
  return row.authMode ?? row.auth_mode ?? "none";
}

function runtimeOf(row: DeployGateRow): string {
  return row.runtime ?? "node";
}

/**
 * Shared deploy/finalize preconditions — runtime and auth mode.
 *
 * The runtime check used to refuse anything but `node` outright. It no longer
 * can: a container app is a supported shape, and whether THIS deployment can
 * build one depends on a registry config that is not in the row. That question
 * is answered where the deploy handle is minted (`startDeploy`), which is also
 * the only place that can name the missing variable.
 */
export function assertDeployAllowed(row: DeployGateRow): void {
  const runtime = runtimeOf(row);
  if (!(BUILD_KINDS as readonly string[]).includes(runtime)) {
    throw new ApiError(
      409,
      "unsupported_runtime",
      `runtime "${runtime}" is not available on this deployment (have: ${BUILD_KINDS.join(", ")})`,
    );
  }
  const authMode = authModeOf(row);
  if (authMode === "third") {
    throw new ApiError(409, "unsupported_auth_mode", "third-party login is not supported for deploy yet");
  }
  if (authMode === "platform" && !appCurrentPublicUrl(row)) {
    throw new ApiError(409, "vanity_required", "platform auth requires an apps public domain");
  }
}

/**
 * Deliberately NOT `DeployGateRow & {…}`: the progress check reads only the
 * deploy-lifecycle columns, and requiring `id`/`slug` here forced callers to
 * hand over a whole row they had no other use for — the supabase backend
 * passed the two columns it actually selects and failed the build's typecheck.
 */
type DeployProgressRow = {
  fcStatus?: string | null;
  fc_status?: string | null;
  deployStartedAt?: Date | string | null;
  deploy_started_at?: Date | string | null;
};

function fcStatusOf(row: DeployProgressRow): string | null {
  return row.fcStatus ?? row.fc_status ?? null;
}

function deployStartedAtOf(row: DeployProgressRow): Date | null {
  const v = row.deployStartedAt ?? row.deploy_started_at;
  if (!v) return null;
  return v instanceof Date ? v : new Date(v);
}

/**
 * An in-progress deploy old enough to be abandoned.
 *
 * Every in-progress status counts, not just `awaiting_build`. `finalizeDeploy`
 * writes `deploying` before calling the FC provisioner, so a process killed at
 * that point left a row no later deploy could ever get past: the staleness
 * escape did not apply to `deploying`, `checkDeployInProgress` answered
 * "blocked" for all time, and every subsequent deploy 409'd with no admin path
 * to reset it.
 */
export function isStaleDeploy(
  fcStatus: string | null | undefined,
  deployStartedAt: Date | null,
  now = Date.now(),
): boolean {
  if (!fcStatus || !DEPLOY_IN_PROGRESS.has(fcStatus) || !deployStartedAt) return false;
  return now - deployStartedAt.getTime() > STALE_DEPLOY_MS;
}

/** @deprecated Use {@link isStaleDeploy}; kept for the narrower original name. */
export function isStaleAwaitingBuild(
  fcStatus: string | null | undefined,
  deployStartedAt: Date | null,
  now = Date.now(),
): boolean {
  if (fcStatus !== "awaiting_build") return false;
  return isStaleDeploy(fcStatus, deployStartedAt, now);
}

/** Whether a new deploy may start, must reclaim a stale attempt, or is blocked. */
export function checkDeployInProgress(row: DeployProgressRow): "ok" | "stale" | "blocked" {
  const fcStatus = fcStatusOf(row);
  if (!fcStatus || !DEPLOY_IN_PROGRESS.has(fcStatus)) return "ok";
  if (isStaleDeploy(fcStatus, deployStartedAtOf(row))) return "stale";
  return "blocked";
}

/**
 * The Function Compute function backing one app.
 *
 * With a slug, this is the SAME label the app is served on
 * (`<slug>-<id8>`, e.g. `python-test-5c714425`), so the function and the
 * hostname can be matched by eye. Reading `tc-app-ed76a811-a3c8-4207-…` in the
 * FC console and `python-test-5c714425.apps.example.com` in a browser gave no
 * way to tell which was which without a database lookup.
 *
 * WITHOUT a slug it returns the original `tc-app-<uuid>`, and that fallback is
 * load-bearing rather than legacy: every already-deployed app stores its name in
 * `apps.fc_function_name`, and the paths that fall back to computing one
 * (delete, logs) must keep computing the name that app is actually running
 * under. A slug is passed only where a NEW function is being minted.
 *
 * The label is reused for a second reason: it is already punycode-encoded and
 * length-checked for DNS, which is strictly stricter than FC's own rule. The
 * one thing DNS allows and FC does not is a leading digit, so a slug starting
 * with one falls back too.
 */
export function appFunctionName(appId: string, slug?: string | null): string {
  return resolveAppFunctionName({ appId, slug: slug ?? null });
}
export function appOssObjectName(appId: string, archiveAttemptId?: string): string {
  return archiveAttemptId ? `apps/${appId}/deploys/${archiveAttemptId}/code.zip` : `apps/${appId}/code.zip`;
}

/**
 * 503 for a deploy attempt on a deployment that cannot provision.
 *
 * `reason` comes from makeDeployDeps and names the empty variable. Without it
 * this answered a bare "deploy provisioning not configured", which is what the
 * user saw in a toast and what got written into `apps.provision_error` — true,
 * and useless for finding out which of APPS_ACCESS_KEY_ID / APPS_OSS_BUCKET /
 * APPS_FC_ENDPOINT was the empty one.
 */
export function deployUnavailable(reason?: string): ApiError {
  return new ApiError(
    503,
    "deploy_unavailable",
    reason ? `deploy provisioning not configured: ${reason}` : "deploy provisioning not configured",
  );
}

// --- Deploy is two calls with a daemon build in between:
//
//   startDeploy  → mint the OSS upload handle; the daemon builds and PUTs there
//   finalizeDeploy → provision the schema, point the function at the uploaded
//                    code with a matching DATABASE_URL, ensure the HTTP trigger
//
// The FC function is created in finalize, NOT in startDeploy. Creating it first
// meant CreateFunction referenced an OSS object the daemon had not uploaded yet,
// and it also forced finalize into a code-only update that had to assume FC
// preserved the environment it could no longer see. Doing both in one step at
// finalize means the code object always exists and the env is always written
// with the database password used by this release.

export interface StartDeployDeps {
  mintUploadUrl: (ossObjectName: string) => Promise<string>;
  /**
   * Registry handle for a container app. Absent on a deployment with no
   * registry configured — a node app deploys there exactly as before, and a
   * container app is refused with the variable to set.
   */
  mintImagePush?: (
    appId: string,
    gitCommitSha: string | null | undefined,
    tag?: string,
  ) => Promise<ImagePushHandle>;
  /** Why `mintImagePush` is absent, for the error a container app gets. */
  imagePushUnavailable?: string;
}

/** What the daemon needs to push this deploy's image, and nothing more. */
export interface ImagePushHandle {
  /** Full reference to push: `<registry>/<namespace>/<repo>:<tag>`. */
  reference: string;
  registry: string;
  username: string;
  password: string;
  expiresAt?: string;
}

export interface StartDeployInput {
  appCode?: string | null;
  functionNamingMode?: FunctionNamingMode;
  environmentCode?: string | null;
  resources?: ResourceTarget;
  appId: string;
  region: string;
  /** Reuse the function already serving a successful deployment. */
  fcFunctionName?: string | null;
  /** Names the function after the app's own hostname label. Absent on a client
   *  that predates this, which then gets the `tc-app-<uuid>` shape. */
  slug?: string | null;
  /**
   * Build kind read by the daemon before the deploy is minted. It determines
   * whether the build receives an archive upload or image-push handle.
   */
  buildKind?: string;
  gitCommitSha?: string | null;
  archiveAttemptId?: string;
}
export interface StartDeployResult {
  fcFunctionName: string;
  fcRegion: string;
  /** Archive deploys only. */
  ossObjectName?: string;
  presignedPut?: string;
  /** Container deploys only. */
  image?: ImagePushHandle;
}

/**
 * Mint the handle this deploy's build will put its result into.
 *
 * Which one it is has to be decided here, before the build runs: an archive
 * travels through a presigned OSS upload and an image is pushed straight to the
 * registry, and the daemon cannot be handed both without having to guess which
 * deploy it is finishing.
 */
export async function startDeploy(deps: StartDeployDeps, input: StartDeployInput): Promise<StartDeployResult> {
  // Validate identity before minting upload/image credentials. Historical
  // callers without persisted mode retain the legacy allocation rule.
  const base = {
    fcFunctionName: resolveAppFunctionName({ ...input, slug: input.slug ?? null }),
    fcRegion: input.region,
  };
  if ((input.functionNamingMode === "environment_code" && !input.resources) ||
      (input.resources && (input.resources.appId !== input.appId.toLowerCase() ||
        input.resources.functionNamingMode !== (input.functionNamingMode ?? "legacy") ||
        input.resources.functionName !== base.fcFunctionName))) {
    throw new ApiError(409, "function_binding_conflict", "Deployment identity mismatch");
  }
  if (isContainerKind(input.buildKind ?? "")) {
    if (!deps.mintImagePush) {
      throw new ApiError(
        503,
        "deploy_unavailable",
        deps.imagePushUnavailable
          ? `container deploys are not configured: ${deps.imagePushUnavailable}`
          : "container deploys are not configured on this deployment",
      );
    }
    const r = input.resources;
    if (r?.deploymentAttemptId || r?.initial === false) {
      throw new ApiError(409, "image_binding_conflict", "Scoped uploads require a single-attempt image grant");
    }
    return { ...base, image: await deps.mintImagePush(input.appId, input.gitCommitSha) };
  }
  const ossObjectName = input.resources ? input.resources.artifactKey : appOssObjectName(input.appId, input.archiveAttemptId);
  if (!ossObjectName || (input.resources && (!input.archiveAttemptId ||
      ossObjectName !== input.resources.artifactPrefix + (input.resources.functionNamingMode === "environment_code" ? "" : "deploys/") +
        input.archiveAttemptId + "/code.zip"))) {
    throw new ApiError(409, "stage_one_deploy_archive_conflict", "Archive reservation required");
  }
  const presignedPut = await deps.mintUploadUrl(ossObjectName);
  return { ...base, ossObjectName, presignedPut };
}

export interface FinalizeDeps {
  /** Trusted B1 operation only. Never populated from the finalize request. */
  scopedDeployment?: ScopedDeploymentSource;
  /** Read fresh origin configuration for every finalize attempt. */
  readOriginAuth?: () => OriginAuthConfig;
  /**
   * Superuser / CREATEDB connection URL (typically `…/postgres` on self-host).
   * Absent → only static apps can finalize; data apps fail naming APPS_DB_ADMIN_URL.
   */
  appsAdminUrl?: string;
  /** Reachable Postgres base URL for rewriting app DATABASE_URL host. */
  appsAppUrl?: string;
  /**
   * The infra profile's environment the two URLs above fall back to when
   * absent. A profile that sets no APPS_DB_APP_URL must not borrow the default
   * account's database host.
   */
  env?: NodeJS.ProcessEnv;
  /** Optional override of {@link provisionAppPostgres} for tests. */
  provisionDb?: typeof provisionAppPostgres;
  /** Optional override of {@link runAppMigrations} for tests. */
  runMigrations?: typeof runAppMigrations;
  verifyStagedZip?: (key: string, signal?: AbortSignal) => Promise<string>;
  /**
   * Whether a finalized image is one this app's own build could have pushed —
   * `imageBelongsToApp`, bound to this deployment's registry.
   *
   * Absent leaves the image unchecked, which is what a deployment with no
   * registry configured gets. That deployment has no container app to finalize
   * either: `startDeploy` refuses one before a build ever runs.
   */
  ownsImage?: (appId: string, image: string) => boolean;
  /** B1 only. Confirm that this attempt pushed the specified immutable manifest. */
  verifyImagePush?: (appId: string, image: string, tag: string) => Promise<boolean>;
  /**
   * Whether the app function joins the private network the apps database is
   * on (`ComputeDriver.joinsPrivateNetwork`). Checked only when APPS_DB_APP_URL
   * is set, i.e. when DATABASE_URL points at an internal host. Absent counts as
   * not joined, so a data_app deploy that could not reach its database is
   * refused here rather than timing out in the function.
   */
  joinsPrivateNetwork?: () => boolean;
  fcOps: {
    /** Only adapters that can recheck credentials immediately before dispatch. */
    ensureScopedFunction?: (
      name: string, args: Parameters<FinalizeDeps["fcOps"]["ensureFunction"]>[1],
      prepareWrite: (variables: Record<string, string>) => Promise<void>,
    ) => Promise<void | FunctionDeployVerifier>;
    ensureFunction: (
      name: string,
      a: {
        expectedFunction?: { id: string | null; account: string; region: string; log?: string };
        ossObjectName: string;
        ossBucketName?: string;
        archiveEvidence?: ZipArtifact;
        verifiedStagingChecksum?: string;
        beforeCandidateWrite?: (expected: VersionConfig) => Promise<void>;
        physicalArchive?: Pick<ZipArtifact, "versionId" | "size">;
        checkScopedArchive?: NonNullable<FinalizeInput["b1Deployment"]>["checkedArchiveChecksum"];
        env: Record<string, string>;
        declaration?: AppDeployDeclaration;
        image?: string;
        verifyDeployment?: boolean;
        verificationSignal?: AbortSignal;
      },
    ) => Promise<void | FunctionDeployVerifier>;
    /**
     * Resolve once FC can serve the function `ensureFunction` just wrote, or
     * report `timeout`; throw when FC says it failed. Absent on a target that
     * serves a function the moment it is written.
     */
    waitUntilReady?: (name: string, opts?: { requireReportedState?: boolean }) => Promise<{ status: string; reason?: string }>;
    ensurePrivateOrigin?: (name: string, target: OriginTarget, signal?: AbortSignal, originKeyInjected?: boolean) => Promise<string>;
    readHttpTriggerId?: (name: string, signal?: AbortSignal) => Promise<string>;
    ensureHttpTrigger: (name: string, signal?: AbortSignal) => Promise<{ internetUrlDisabled: true }>;
    /** Absent on a deployment that has no route domain configured. */
    ensureCustomDomain?: (functionName: string, domainName: string, target: OriginTarget, signal?: AbortSignal) => Promise<string>;
    /**
     * Apply `start.alwaysOn` as the function's minimum instance count. Absent
     * on a target without scaling control (self-host never scales to zero).
     */
    setMinInstances?: (functionName: string, minInstances: number, signal?: AbortSignal) => Promise<{ changed: boolean }>;
  };
  genPassword?: () => string;
  extraEnv?: (input: FinalizeInput) => Record<string, string>;
  /**
   * Create the SLS project and logstore the function's `logConfig` points at.
   *
   * Called before the function is created, because Function Compute rejects a
   * `logConfig` naming a project that does not exist. Required for bound logs.
   */
  ensureLogStore?: () => Promise<void>;
  logDestination?: () => { project: string; logstore: string } | undefined;
}
export interface FinalizeInput {
  /** Internal C2 sealed source. Unrelated to the target FC operation attempt. */
  promotionArchiveAttemptId?: string;
  /** Server-only C1 capability. No trigger or scaling writes during preparation. */
  fcCandidate?: {
    physicalArchive: Pick<ZipArtifact, "versionId" | "size">;
    beginLatest(): Promise<VersionRef | null>;
    beforeWrite(config: VersionConfig): Promise<void>;
    complete(evidence: FunctionDeployEvidence, desired: Record<string, string>): Promise<VersionRef>;
  };
  /** Internal operation capability constructed after the service claims a sealed B2 deployment. */
  b1Deployment?: Awaited<ReturnType<typeof import("../app-api/b1-evidence.js").deploymentSource>>;
  /** Active environments may release the fence only on a known outcome. */
  requireConfirmedDeployment?: boolean;
  appCode?: string | null;
  functionNamingMode?: FunctionNamingMode;
  environmentCode?: string | null;
  resources?: ResourceTarget;
  appId: string;
  slug: string;
  databasePassword?: string;
  /** `public.orgs.id` — required when the app needs a database. */
  orgId?: string | null;
  /** `static_web` / `slides` / `data_app`. Unknown values mean `data_app` —
   *  that is what every app created before types existed actually is. */
  appType: string;
  fcFunctionName: string;
  ossObjectName: string;
  ossBucketName?: string;
  archiveEvidence?: ZipArtifact;
  /**
   * Injected by the repo when auth_mode=platform. Convenience for the app's own
   * code only — the login wall itself lives in the proxy. Never a service role.
   */
  platformAuthEnv?: Record<string, string>;
  /** Server-only values for an enrolled Stage 1 deployment requiring provider readback. */
  stageOneEnv?: Record<string, string>;
  verificationSignal?: AbortSignal;
  /**
   * File-storage wiring for the app, built by the repo because minting the
   * token needs the service role (app_secrets). Same division of labour as
   * platformAuthEnv: this module composes the function's env, it does not own
   * any credential.
   */
  storageEnv?: Record<string, string>;
  /**
   * `TEAMCLU_CRON_SIGNING_KEY`, the key the scheduler signs this app's cron
   * requests with (app-cron-signing.ts). Absent when the deployment has no app
   * secrets key; the app then gets no signatures to verify.
   */
  cronSigningEnv?: Record<string, string>;
  /** Server-side fence and credential recheck after migrations, before dispatch. */
  deploymentEnvironmentId?: string;
  verifyRuntimeSecrets?: (env: Record<string, string>) => Promise<void>;
  /**
   * The operator's own variables (amux.app_env_vars), secrets already opened.
   * Applied UNDER everything the platform sets, never over it — see the merge
   * in finalizeDeploy.
   */
  userEnv?: Record<string, string>;
  /**
   * The daemon-validated build and start declaration. The FC client rejects an
   * absent value rather than inventing a Node start command.
   */
  declaration?: AppDeployDeclaration;
  /**
   * The image the build pushed, for a `container` app. Required for one:
   * there is no code object for that deploy, so a finalize without it would
   * point the function at whatever the previous deploy left in OSS.
   */
  image?: string;
  /**
   * The repo's `migrations/*.sql` at the built revision, already validated and
   * sorted ({@link parseAppMigrations}). Run before anything that could cut
   * off the version still serving — see app-migrations.ts.
   */
  migrations?: AppMigration[];
  /** Recorded in the migration ledger next to each file it applied. */
  gitCommitSha?: string | null;
}

// Lives with the rest of what a type means; re-exported for the callers that
// have always imported it from here.
export { needsDatabase };

// build+start declaration parsers — call sites migrate here before Task 2/3.
export {
  BUILD_KINDS,
  CONTAINER_RUNTIME_FC,
  FC_CODE_RUNTIMES,
  checkStartEnvironment,
  isContainerKind,
  layerArn,
  parseAppDeployDeclaration,
  parseDeclaredBuildKind,
  resolveLayers,
  type AppBuildKind,
  type AppBuildSpec,
  type AppDeployDeclaration,
  type AppStartSpec,
} from "./app-runtime-spec.js";

export function unknownDeploymentOutcome() {
  return Object.assign(new ApiError(503, "provider_outcome_unknown",
    "Deployment could not be verified. Reconcile the provider state before retrying."),
    { providerOutcomeUnknown: true, providerOutcome: "unknown" as const });
}

/** Same merge for the deployment and a read-only reconstruction of desired
 * configuration. Only pass the platform-resolved database URL. */
export function effectiveRuntimeEnv(deps: Pick<FinalizeDeps, "extraEnv">, input: FinalizeInput, databaseUrl?: string) {
  const env: Record<string, string> = { NODE_ENV: "production" };
  if (input.declaration) {
    env.PORT = String(input.declaration.start.port);
  }

  if (databaseUrl !== undefined) env.DATABASE_URL = databaseUrl;
  // The operator's own variables go UNDER everything the platform sets, so a
  // user key can never take DATABASE_URL or the storage token away from the
  // app. The write endpoint also refuses the reserved names (app-env.ts), but
  // that only guards rows written through it — this guards the rest.
  const platform: Record<string, string> = {};
  if (input.platformAuthEnv) Object.assign(platform, input.platformAuthEnv);
  if (input.storageEnv) Object.assign(platform, input.storageEnv);
  if (input.cronSigningEnv) Object.assign(platform, input.cronSigningEnv);
  if (deps.extraEnv) Object.assign(platform, deps.extraEnv(input));
  if (input.stageOneEnv) Object.assign(platform, input.stageOneEnv);

  if (input.deploymentEnvironmentId) {
    platform.TEAMCLU_APP_ID = input.appId;
    platform.TEAMCLU_APP_ENVIRONMENT_ID = input.deploymentEnvironmentId;
  }
  if (input.userEnv) {
    for (const [k, v] of Object.entries(input.userEnv)) {
      if (k in env || k in platform) continue; // platform wins, silently and always
      env[k] = v;
    }
  }
  Object.assign(env, platform);
  // Only the fenced, confirmed FC write callback may provide this key.
  delete env[ORIGIN_KEY];

  return env;
}

export async function finalizeDeploy(deps: FinalizeDeps, input: FinalizeInput): Promise<{
  candidate?: VersionRef; fcEndpoint?: string; triggerId?: string; deploymentEvidence?: FunctionDeployEvidence; providerOutcome?: "confirmed";
}> {
  if (!input.requireConfirmedDeployment) return applyDeployment(deps, input);
  let dispatched = false;
  try {
    const result = await applyDeployment(deps, input, () => { dispatched = true; });
    if (input.fcCandidate) {
      if (!("candidate" in result) || !result.candidate) throw unknownDeploymentOutcome();
      return result;
    }
    if (input.deploymentEnvironmentId) {
      const triggerId = await deps.fcOps.readHttpTriggerId?.(input.fcFunctionName, input.verificationSignal);
      const old = input.resources?.bindings.find(b => b.purpose === "trigger");
      if (!triggerId || !/^[A-Za-z0-9_-]{1,128}$/.test(triggerId) || (old && old.external_id !== triggerId))
        throw unknownDeploymentOutcome();
      return { ...result, triggerId, providerOutcome: "confirmed" };
    }
    return { ...result, providerOutcome: "confirmed" };
  } catch (error) {
    if (error instanceof FunctionArchiveRejectedError && !input.verificationSignal?.aborted) {
      throw Object.assign(new ApiError(409, "archive_unverified", "The deployment archive could not be verified"),
        { providerOutcome: "not_written" as const });
    }
    if (error instanceof FunctionWriteRejectedError && !input.verificationSignal?.aborted) {
      const code = error.operation === "create" ? "function_create_rejected" : "function_update_rejected";
      throw Object.assign(new ApiError(502, code, error.message),
        { providerOutcome: "not_written" as const });
    }
    // Once the write was submitted, later failures (including origin
    // reconciliation and readback) cannot establish that the old code serves.
    if (dispatched || input.verificationSignal?.aborted || (error as any)?.providerOutcomeUnknown) {
      throw unknownDeploymentOutcome();
    }
    const safe = error instanceof ApiError ? error :
      new ApiError(502, "finalize_failed", "Deployment preparation failed");
    throw Object.assign(safe, { providerOutcome: "not_written" as const });
  }
}

async function applyDeployment(deps: FinalizeDeps, input: FinalizeInput, beforeWrite?: () => void) {
  const { verificationSignal } = input;
  verificationSignal?.throwIfAborted();
  if (input.deploymentEnvironmentId !== undefined || input.resources?.deploymentAttemptId || input.resources?.initial === false) {
    if (!input.deploymentEnvironmentId || input.resources?.environmentId !== input.deploymentEnvironmentId ||
        input.resources.functionName !== input.fcFunctionName || !input.verifyRuntimeSecrets || input.stageOneEnv) {
      throw new ApiError(409, "app_runtime_identity_unverified", "Invalid deployment target");
    }
    for (const key of Object.keys(input.userEnv ?? {})) parseEnvKey(key);
  }
  const log = input.resources?.bindings.find(b => b.purpose === "log")?.external_id;
  if (log) checkedLogDestination(log, deps.logDestination?.());
  // First, before anything is provisioned. `parseDeployedImage` has already
  // checked that an image is present iff the runtime is `container`, but not
  // *which* image — and this value is what the function is pointed at. An
  // image the app's own build could not have pushed makes this a rejected
  // deploy, so it must not also be a half-provisioned one: past here a
  // Postgres schema is created and a log store ensured.
  const scopedZip = input.deploymentEnvironmentId && input.declaration && !isContainerKind(input.declaration.build.kind);
  if (input.fcCandidate) {
    if (!scopedZip || !usesPrivateFcOrigin() || input.b1Deployment || deps.scopedDeployment || input.image)
      throw new ApiError(409, "fc_candidate_unavailable", "Versioned deployment unavailable");
    // No adapter can currently direct a private, read-only HTTP check to a
    // numeric qualifier. Never substitute a request against the old stable.
    if (input.declaration.start.healthCheckPath)
      throw new ApiError(409, "fc_candidate_health_unavailable", "Candidate health check unavailable");
  }
  if (scopedZip) {
    const attempt = input.fcCandidate && input.promotionArchiveAttemptId
      ? input.promotionArchiveAttemptId : input.resources?.deploymentAttemptId;
    if (!input.requireConfirmedDeployment || !attempt || !input.ossBucketName ||
        input.ossBucketName !== input.resources?.artifactBucket ||
        !validArchiveSource(input.ossBucketName, input.ossObjectName, input.archiveEvidence,
          { appId: input.appId, attemptId: attempt })) {
      throw new ApiError(409, "artifact_conflict", "A sealed deployment archive is required");
    }
  } else if (input.ossBucketName !== undefined || input.archiveEvidence !== undefined) {
    throw new ApiError(409, "artifact_conflict", "Unexpected release archive");
  }
  if (input.resources && input.declaration &&
      (input.resources.appId !== input.appId.toLowerCase() || (isContainerKind(input.declaration.build.kind)
        ? input.resources.artifactKey !== null
        : !input.resources.artifactKey || (!scopedZip && input.ossObjectName !== input.resources.artifactKey)))) {
    throw new ApiError(409, "stage_one_deploy_archive_conflict", "Archive reservation mismatch");
  }
  if (input.image && deps.ownsImage && !deps.ownsImage(input.appId, input.image)) {
    throw new ApiError(
      400,
      "validation_failed",
      "image must name this app's own repository in this deployment's registry — finalize with the reference the build reported",
    );
  }

  const scopedContainer = input.deploymentEnvironmentId && input.declaration && isContainerKind(input.declaration.build.kind);
  const digest = scopedContainer && input.image ? immutableImageDigest(input.image) : undefined;
  if (scopedContainer) {
    const attempt = input.resources?.deploymentAttemptId;
    if (!input.image || !digest || !attempt || !input.requireConfirmedDeployment || !deps.ownsImage ||
        !await deps.verifyImagePush?.(input.appId, input.image, environmentImageTag(input.deploymentEnvironmentId!, attempt))) {
      throw new ApiError(409, "image_binding_conflict", "Cannot verify the immutable image for this deployment attempt");
    }
  }

  if (input.stageOneEnv && input.image && !/@sha256:[a-f0-9]{64}$/i.test(input.image)) {
    throw new ApiError(409, "stage_one_deploy_image_digest_required", "An enrolled App requires an immutable container image digest");
  }

  // Scoped ZIPs were already checked by the sealed release path.
  const verifiedStagingChecksum = !scopedZip && input.declaration && !isContainerKind(input.declaration.build.kind)
    ? await deps.verifyStagedZip?.(input.ossObjectName, verificationSignal)
    : undefined;

  const scoped = input.b1Deployment ?? deps.scopedDeployment;
  if (scoped && !deps.fcOps.ensureScopedFunction) {
    throw new ApiError(409, "app_runtime_identity_unverified", "Scoped deployment guard unavailable");
  }
  if (input.fcCandidate) {
    const candidate = await input.fcCandidate.beginLatest();
    if (candidate) return { candidate };
  }
  const injectScoped = scoped
    ? await prepareScopedDeployment(scoped, input, deps.env) : undefined;

  const target = { appId: input.appId, slug: input.slug,
    ...(input.resources?.initial === false && { originEnvironmentId: input.resources.environmentId }),
    ...(input.appCode !== undefined ? { appCode: input.appCode } : {}),
    ...(input.environmentCode !== undefined ? { environmentCode: input.environmentCode } : {}),
    ...(input.functionNamingMode !== undefined ? { functionNamingMode: input.functionNamingMode } : {}),
  };
  resolveAppFunctionName({ ...target, fcFunctionName: input.fcFunctionName });
  const { host: routeHost } = validateAppOrigin(target, deps.readOriginAuth);
  const privateOrigin = usesPrivateFcOrigin();
  if (privateOrigin ? !deps.fcOps.ensurePrivateOrigin : !deps.fcOps.ensureCustomDomain) throw new ApiError(503, "origin_security_unavailable", "origin security unavailable: routeConfig");

  let databaseUrl: string | undefined;
  const migrations = input.migrations ?? [];
  if (migrations.length > 0 && !needsDatabase(input.appType)) {
    throw new ApiError(409, "app_has_no_database",
      `this app has no database (type ${input.appType}), so its migrations/ folder cannot run. Set the app type to data_app, or remove migrations/.`);
  }

  if (needsDatabase(input.appType)) {
    const appsAdminUrl = deps.appsAdminUrl ?? readAppsAdminUrl(deps.env);
    if (!appsAdminUrl) {
      throw new Error("apps database is not configured (APPS_DB_ADMIN_URL)");
    }
    const appsAppUrl = deps.appsAppUrl ?? readAppsAppUrl(deps.env);
    if (appsAppUrl && !deps.joinsPrivateNetwork?.()) {
      throw new Error(
        "APPS_FC_VPC_ID, APPS_FC_VSWITCH_ID, and APPS_FC_SECURITY_GROUP_ID are required when APPS_DB_APP_URL is set — deployed app functions must join the App Postgres VPC",
      );
    }
    const orgId = input.orgId?.trim();
    if (!orgId) {
      throw new Error("data_app deploy requires the app's org (apps.org_id)");
    }
    if ((input.functionNamingMode === "environment_code" && !input.resources) ||
        (input.resources && (input.resources.functionNamingMode !== (input.functionNamingMode ?? "legacy") ||
          (input.functionNamingMode === "environment_code" && input.resources.environmentCode !== input.environmentCode)))) {
      throw new Error("missing database environment");
    }
    if (input.resources) {
      const pin = input.resources.databasePin;
      if (!pin || pin.endpoints !== pgEndpoints(appsAdminUrl, appsAppUrl) ||
          pin.instance !== (deps.env ?? process.env).APPS_RDS_INSTANCE_ID ||
          pin.account !== input.resources.account || pin.region !== input.resources.region ||
          pin.profile !== input.resources.infraProfile) throw new Error("database reservation conflict");
    }
    const databaseTarget = { orgId, appId: input.appId, slug: input.slug,
      ...(input.resources ? { resources: input.resources } : {}) };
    checkedPgNames(databaseTarget);
    const workbenchReaderPassword = automaticWorkbenchPassword(appSqlWorkbenchConfig(deps.env ?? process.env), databaseTarget);
    // Migrations first, while the live function's password still works: a
    // file that fails here leaves the previous version serving untouched.
    // The compatibility path still rotates only after migrations.
    if (migrations.length > 0) {
      await (deps.runMigrations ?? runAppMigrations)(appsAdminUrl, {
        ...databaseTarget,
        migrations,
        databasePassword: input.databasePassword,
        gitCommitSha: input.gitCommitSha ?? null,
        workbenchReaderPassword,
      });
      verificationSignal?.throwIfAborted();
    }
    // provisionAppPostgres creates tc_org_<orgId> if needed, then a schema +
    // login role inside it. Durable deployments authenticate again after migrations.
    const password = input.databasePassword ?? (deps.genPassword ?? (() => randomBytes(18).toString("base64url")))();
    const provision = deps.provisionDb ?? provisionAppPostgres;
    const conn = await provision(appsAdminUrl, {
      ...databaseTarget,
      password,
      ...(input.databasePassword !== undefined ? { preserveExistingPassword: true, verifyLogin: true } : {}),
      workbenchReaderPassword,
    });
    databaseUrl = resolveAppConnectionString(
      conn.connectionString,
      appsAdminUrl,
      appsAppUrl,
      deps.env,
    );
  }

  const env = effectiveRuntimeEnv(deps, input, databaseUrl);

  // Unbound apps may still deploy without logging. A bound app must keep
  // its confirmed destination even if this profile had a transient outage.
  if (log || deps.ensureLogStore) {
    try {
      if (!deps.ensureLogStore) throw new Error("Missing log store provisioner");
      await deps.ensureLogStore();
    } catch {
      if (log) throw new ApiError(503, "log_store_unavailable", "The bound log store could not be confirmed");
      console.warn("[apps] deploying without logs — log store not ready");
    }
  }

  // Ordinary A1 ZIPs need the same acknowledged archive and paired readbacks
  // as enrolled apps. FC may omit both status fields for an archive write.
  const verifyDeployment = !!scopedContainer || !!input.stageOneEnv || (
    !!input.requireConfirmedDeployment && !!input.declaration && !isContainerKind(input.declaration.build.kind)
  );
  if (input.verifyRuntimeSecrets) await input.verifyRuntimeSecrets(env);
  let verify: void | FunctionDeployVerifier;
  let readyEvidence: FunctionDeployEvidence | undefined;
  let originKeyInjected = false;
  try {
    verificationSignal?.throwIfAborted();
    if (log) checkedLogDestination(log, deps.logDestination?.());
    const args = {
      ...(input.resources ? { expectedFunction: {
        id: input.resources.functionId, account: input.resources.account, region: input.resources.region,
        ...(log ? { log } : {}),
      } } : {}),
      ossObjectName: input.ossObjectName,
      ...(input.fcCandidate && {
        physicalArchive: input.fcCandidate.physicalArchive,
        beforeCandidateWrite: async (config: VersionConfig) => {
          try {
            await input.fcCandidate.beforeWrite(config);
          } catch {
            // The guard performs reads only. Its timeout cannot represent
            // a lost SDK write reply. Never expose SDK or credential details.
            throw new Error("Candidate dispatch guard failed");
          }
          verificationSignal?.throwIfAborted();
          beforeWrite?.();
        },
      }),
      ...(scopedZip && input.b1Deployment && {
        physicalArchive: input.b1Deployment.physicalArchive,
        checkScopedArchive: input.b1Deployment.checkedArchiveChecksum,
      }),
      ...(scopedZip ? { ossBucketName: input.ossBucketName, archiveEvidence: input.archiveEvidence } : {}),
      ...(verifiedStagingChecksum !== undefined && { verifiedStagingChecksum }),
      env,
      declaration: input.declaration,
      image: input.image,
      ...(verifyDeployment ? { verifyDeployment } : {}),
      ...(verificationSignal ? { verificationSignal } : {}),
    };
    if (injectScoped) {
      verify = await deps.fcOps.ensureScopedFunction!(input.fcFunctionName, args, async variables => {
        await injectScoped(variables);
        originKeyInjected = Object.hasOwn(variables, ORIGIN_KEY);
        beforeWrite?.();
      });
    } else {
      if (!input.fcCandidate) beforeWrite?.();
      verify = await deps.fcOps.ensureFunction(input.fcFunctionName, args);
    }
    verificationSignal?.throwIfAborted();
    if (verifyDeployment) {
      if (!verify) throw new Error("Provider deployment verification unavailable");
      readyEvidence = await verify(true);
      if (scopedZip && (readyEvidence.artifactKind !== "fc-zip-checksum" ||
          readyEvidence.artifactIdentity !== input.archiveEvidence?.crc64)) throw new Error("Archive checksum mismatch");
      if (scopedContainer && (readyEvidence.artifactKind !== "image-sha256" ||
          readyEvidence.artifactIdentity !== digest)) throw new Error("Container digest mismatch");
    } else {
      await waitForFunction(deps, input.fcFunctionName, input.requireConfirmedDeployment);
    }
  } catch (error) {
    verificationSignal?.throwIfAborted();
    if (error instanceof ScopedWriteRejected) throw error;
    if (input.requireConfirmedDeployment && (error instanceof FunctionWriteRejectedError ||
        (scopedZip && error instanceof FunctionArchiveRejectedError))) throw error;
    if (!verifyDeployment) throw error;
    throw unverifiedFunctionDeployment(error);
  }
  if (input.fcCandidate) {
    if (!verify || !readyEvidence) throw unknownDeploymentOutcome();
    const evidence = await verify(false);
    if (evidence.functionId !== readyEvidence.functionId || evidence.deployMarker !== readyEvidence.deployMarker ||
        evidence.artifactKind !== readyEvidence.artifactKind || evidence.artifactIdentity !== readyEvidence.artifactIdentity)
      throw unknownDeploymentOutcome();
    const candidate = await input.fcCandidate.complete(evidence, env);
    return { candidate, deploymentEvidence: evidence };
  }
  const complete = async (endpoint: string) => {
    verificationSignal?.throwIfAborted();
    await applyAlwaysOn(deps, input);
    verificationSignal?.throwIfAborted();
    if (!verifyDeployment || !verify) return { fcEndpoint: endpoint };
    try {
      const deploymentEvidence = await verify(false);
      if (!readyEvidence || deploymentEvidence.functionId !== readyEvidence.functionId ||
          deploymentEvidence.deployMarker !== readyEvidence.deployMarker ||
          deploymentEvidence.artifactKind !== readyEvidence.artifactKind ||
          deploymentEvidence.artifactIdentity !== readyEvidence.artifactIdentity) throw Error();
      return { fcEndpoint: endpoint, deploymentEvidence };
    } catch (error) {
      verificationSignal?.throwIfAborted();
      throw unverifiedFunctionDeployment(error);
    }
  };
  try {
    verificationSignal?.throwIfAborted();
    if (privateOrigin) {
      const endpoint = await deps.fcOps.ensurePrivateOrigin!(input.fcFunctionName, target, verificationSignal, originKeyInjected);
      return await complete(endpoint);
    }
    const trigger = await deps.fcOps.ensureHttpTrigger(input.fcFunctionName, verificationSignal);
    verificationSignal?.throwIfAborted();
    if (trigger?.internetUrlDisabled !== true) {
      throw new ApiError(409, "origin_security_drift", "origin security drift: disableURLInternet");
    }
    // Provider verifies trigger, HTTP domain, JWT and extra entrypoints
    // before this URL can reach the Live-state commit in the repository.
    const endpoint = await deps.fcOps.ensureCustomDomain!(input.fcFunctionName, routeHost, target, verificationSignal);
    if (endpoint !== `http://${routeHost}`) {
      throw new ApiError(409, "origin_security_drift", "origin security drift: originEndpoint");
    }
    return await complete(endpoint);
  } catch (error) {
    verificationSignal?.throwIfAborted();
    if (error instanceof ApiError) throw error;
    const prefix = "FC origin security drift:";
    if ((error as Error)?.message?.startsWith(prefix)) {
      const fields = projectOriginSecurity({ driftFields: (error as Error).message.slice(prefix.length).split(",").map(field => field.trim()) }).driftFields;
      const unavailable = fields.some(field => ["originAuth", "getTrigger", "getCustomDomain", "listTriggers", "listCustomDomains"].includes(field));
      throw new ApiError(unavailable ? 503 : 409, unavailable ? "origin_security_unavailable" : "origin_security_drift",
        `origin security ${unavailable ? "unavailable" : "drift"}: ${fields.join(", ") || "routeConfig"}`);
    }
    throw new ApiError(503, "origin_security_unavailable", "origin security unavailable: routeConfig");
  }
}

function unverifiedFunctionDeployment(error: unknown) {
  // SDK errors can retain request bodies containing the entire App env.
  const code = String((error as { code?: string })?.code ?? "");
  const ambiguous = code === "FunctionReadbackUnavailable" || /timeout|timedout|econnreset|econnaborted/i.test(code);
  return Object.assign(new ApiError(502, "stage_one_deploy_unverified", "Function deployment could not be verified"),
    { providerOutcomeUnknown: ambiguous });
}

/**
 * Where a deployed app calls back to mint its storage credentials.
 *
 * A dedicated variable rather than a reuse of AUTH_BASE_URL (GoTrue's) or of
 * the request origin (finalize has no request): the app dials this from
 * Function Compute, outside our network, so it has to be the public Cloud API
 * host and nothing internal. Unset means the app simply gets no storage env -
 * the control panel's file browser keeps working, the app just cannot write
 * files of its own.
 */
export function readAppsCloudApiUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.APPS_CLOUD_API_URL ?? "").trim().replace(/\/+$/, "");
}

function runtimeBase(input: {cloudApiUrl:string; appId:string; appEnvironmentId?:string}) {
  const base = input.cloudApiUrl + "/v1/apps/" + input.appId;
  return input.appEnvironmentId ? base + "/environments/" + input.appEnvironmentId : base;
}

/** The env an app needs to fetch and use its own STS credentials. */
export function buildAppStorageEnv(input: {
  appEnvironmentId?: string;
  appId: string;
  token: string;
  bucket: string;
  prefix: string;
  region: string;
  endpoint: string;
  cloudApiUrl: string;
}): Record<string, string> {
  return {
    TEAMCLU_APP_ID: input.appId,
    TEAMCLU_STORAGE_TOKEN: input.token,
    TEAMCLU_STORAGE_STS_URL: `${runtimeBase(input)}/storage/sts`,
    TEAMCLU_STORAGE_BUCKET: input.bucket,
    TEAMCLU_STORAGE_PREFIX: input.prefix,
    TEAMCLU_STORAGE_REGION: input.region,
    TEAMCLU_STORAGE_ENDPOINT: input.endpoint,
  };
}

/**
 * The env an app needs to post server actions into its main session
 * (docs/specs/2026-11-29-app-agent-session-design.md §11). Injected on every
 * finalize whether or not server actions are on: the switch decides, so
 * turning it on needs no redeploy.
 */
export function buildAppActionEnv(input: {
  appEnvironmentId?: string;
  appId: string;
  token: string;
  cloudApiUrl: string;
}): Record<string, string> {
  return {
    TEAMCLU_APP_ID: input.appId,
    TEAMCLU_ACTION_TOKEN: input.token,
    TEAMCLU_ACTION_URL: `${runtimeBase(input)}/server-actions`,
  };
}

/**
 * Hold the deploy until FC can serve what `ensureFunction` wrote, so `live`
 * means the page answers rather than `412 function is pending state` (a new
 * container app spends ~20 s pulling its image). A function FC failed to start
 * fails the deploy with FC's reason — the old version, if any, keeps serving
 * and the row is not marked live. Running out of time only logs: FC is still
 * working, and that is how every deploy behaved before this wait.
 */
async function waitForFunction(deps: FinalizeDeps, functionName: string, required = false): Promise<void> {
  if (required) {
    const result = await deps.fcOps.waitUntilReady?.(functionName, { requireReportedState: true });
    if (result?.status !== "ready") throw unknownDeploymentOutcome();
    return;
  }
  if (!deps.fcOps.waitUntilReady) return;
  let result: { status: string; reason?: string };
  try {
    result = await deps.fcOps.waitUntilReady(functionName);
  } catch (e) {
    if (e instanceof FunctionNotReadyError) {
      throw new ApiError(502, "function_start_failed", e.message);
    }
    // Could not read the state at all: no worse than not having asked.
    console.warn(`[apps] ${functionName}: could not read the function's state: ${e}`);
    return;
  }
  if (result.status === "timeout") {
    console.warn(`[apps] ${functionName}: still not ready when the wait ran out${result.reason ? ` (${result.reason})` : ""}; marking live anyway`);
  }
}

/**
 * "保持在线": converge the minimum instance count to what the declaration says.
 *
 * Every deploy writes it (1 when `start.alwaysOn`, else 0), so the repository is
 * the source of truth: a value set by hand in the console is reset on the next
 * deploy rather than lingering as an invisible standing cost. A failure here is
 * logged and does not fail the deploy — the app is live and correct, it only
 * keeps scaling to zero, and the next deploy tries again.
 */
async function applyAlwaysOn(deps: FinalizeDeps, input: FinalizeInput): Promise<void> {
  if (!deps.fcOps.setMinInstances) return;
  const minInstances = input.declaration?.start.alwaysOn === true ? 1 : 0;
  try {
    const { changed } = await deps.fcOps.setMinInstances(input.fcFunctionName, minInstances, input.verificationSignal);
    if (changed) console.info(`[apps] ${input.fcFunctionName}: minimum instances set to ${minInstances}`);
  } catch (e) {
    input.verificationSignal?.throwIfAborted();
    const detail = input.stageOneEnv ? "" : `: ${e}`;
    console.warn(`[apps] ${input.fcFunctionName}: could not set minimum instances to ${minInstances}${detail}`);
  }
}
