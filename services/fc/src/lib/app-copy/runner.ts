import { ApiError } from "../http-utils.js";
import { isDeepStrictEqual } from "node:util";
import { databaseReservation } from "../app-environments/resources.js";
import { checkPgAdmin, checkedPgNames, pgNames, type PgResources } from "../provisioning/pg-name.js";
import { needsDatabase } from "../validation/app-type.js";
import type { CopyGit, CopyJob, CopyResources, CopyStage, GitCopySource, GitCopyTarget } from "./contract.js";
import * as postgres from "./postgres-snapshot.js";
import { CopyLeaseLost } from "./store.js";

export interface CopySource extends GitCopySource {
  slug: string;
  databaseExpected: boolean;
  resources?: PgResources;
  infraProfile: string | null;
}

export interface CopyRunnerStore {
  claim(now: Date, until: Date): Promise<CopyJob | null>;
  get(id: string): Promise<CopyJob | null>;
  authorize(user: string, app: string, team: string): Promise<boolean>;
  source(app: string, job?: CopyJob): Promise<CopySource | null>;
  checkpoint(id: string, lease: string, stage: CopyStage, resources: CopyResources, snapshot?: postgres.SchemaSnapshot): Promise<CopyJob>;
  snapshot(id: string, lease: string): Promise<postgres.SchemaSnapshot | null>;
  publish(id: string, lease: string): Promise<CopyJob>;
  fail(id: string, lease: string, code: string, nextRun?: Date): Promise<CopyJob>;
  retry(id: string, lease: string, nextRun: Date): Promise<CopyJob>;
  markCleaned(id: string, lease: string): Promise<CopyJob>;
}

export interface CopyRunnerDeps {
  store: CopyRunnerStore;
  git: CopyGit;
  db: Pick<typeof postgres, "captureSchemaSnapshot" | "restoreSchemaSnapshot" | "verifySchemaSnapshot" | "cleanupSchemaSnapshot">;
  databaseEnv(profile: string | null): NodeJS.ProcessEnv;
  adminUrl(profile: string | null): string | undefined;
  targetProfile(org: string): string | null;
  onPublished?(appId: string, signal: AbortSignal): Promise<unknown>;
}

const STAGE_BUDGET = 29_000;
const COMMIT_MARGIN = 1_500;
const STAGE_ATTEMPTS = 4;
const PERMANENT_ERRORS = new Set([
  "app_copy_source_not_found", "app_copy_not_authorized", "app_copy_source_changed", "app_copy_name_conflict",
  "app_copy_source_unavailable", "app_copy_source_reader_unavailable",
  "app_copy_sensitive_content", "app_copy_unsupported_git_object", "app_copy_snapshot_too_large",
  "app_copy_git_snapshot_changed", "app_copy_target_conflict", "app_copy_schema_ownership",
  "app_copy_schema_changed", "app_copy_migration_mismatch", "app_copy_schema_unsupported",
  "app_copy_pending_database_mode", "app_copy_invalid_checkpoint", "app_copy_snapshot_invalid",
]);
const RETRYABLE_ERRORS = new Set(["app_copy_git_unavailable", "app_copy_schema_unavailable"]);

function expected(value: string | undefined): string {
  if (!value) throw new ApiError(409, "app_copy_invalid_checkpoint", "Copy checkpoint incomplete.");
  return value;
}

function sourceChanged(): never {
  throw new ApiError(409, "app_copy_source_changed", "Source app configuration changed during copying.");
}

function schemaUnavailable(): never {
  throw new ApiError(503, "app_copy_schema_unavailable", "The copy could not access its database schema.");
}

async function currentSource(deps: CopyRunnerDeps, job: CopyJob): Promise<CopySource> {
  if (!await deps.store.authorize(job.userId, job.sourceAppId, job.targetTeamId)) {
    throw new ApiError(403, "app_copy_not_authorized", "App copy authorization changed.");
  }
  const source = await deps.store.source(job.sourceAppId, job);
  if (!source) return sourceChanged();
  if (typeof source.databaseExpected !== "boolean") schemaUnavailable();
  const pin = job.resources;
  if (pin.sourceDatabaseExpected !== undefined && pin.sourceDatabaseExpected !== source.databaseExpected) sourceChanged();
  if (pin.sourceCommitSha && (pin.sourceOrgId !== source.orgId || pin.sourceSlug !== source.slug
    || pin.sourceInfraProfile !== source.infraProfile || pin.sourceGitOwner !== deps.git.sourceOwner(source))) {
    sourceChanged();
  }
  return source;
}

function gitTarget(job: CopyJob): GitCopyTarget {
  return { appId: job.targetAppId, orgId: job.targetOrgId, jobId: job.id, owner: expected(job.resources.targetGitOwner) };
}

function dbTarget(job: CopyJob) {
  const app = { appId: job.targetAppId, orgId: job.targetOrgId, slug: job.targetSlug };
  const { targetEnvironmentId: environmentId, targetNamingMode: mode } = job;
  // Pre-expansion jobs have neither field. Never consult the current gate.
  if ((mode == null || mode === "app_code") && environmentId == null) return app;
  if (mode !== "environment_code" || !environmentId) {
    throw new ApiError(409, "app_copy_invalid_checkpoint", "Invalid copy database pin.");
  }
  return { ...app, resources: { ...app, environmentId, functionNamingMode: mode, ...pgNames(app, environmentId) } };
}

function currentDatabase(deps: CopyRunnerDeps, job: CopyJob) {
  const profile = job.resources.targetInfraProfile ?? null;
  const env = deps.databaseEnv(profile);
  const adminUrl = env.APPS_DB_ADMIN_URL?.trim();
  if (!adminUrl) return schemaUnavailable();
  const target = dbTarget(job);
  const pin = databaseReservation(checkedPgNames(target), profile, env);
  return { target, adminUrl, pin };
}

function reservedDatabase(deps: CopyRunnerDeps, job: CopyJob) {
  const actual = currentDatabase(deps, job);
  if (!isDeepStrictEqual(job.resources.targetDatabase, actual.pin)) schemaUnavailable();
  return actual;
}

async function artifact(deps: CopyRunnerDeps, job: CopyJob, lease: string) {
  if (!job.resources.snapshotRef) return null;
  const snapshot = await deps.store.snapshot(job.id, lease);
  if (!snapshot || postgres.schemaSnapshotDigest(snapshot) !== job.resources.snapshotChecksum) {
    throw new ApiError(409, "app_copy_snapshot_invalid", "Stored copy snapshot could not be verified.");
  }
  return snapshot;
}

async function inspectSource(deps: CopyRunnerDeps, job: CopyJob, source: CopySource, signal: AbortSignal) {
  const {git, db} = deps;
  const {resources} = job;
  const {treeId, migrations} = await git.inspectSource(source, expected(resources.sourceCommitSha), signal);
  if (job.sourcePin && job.sourcePin.tree !== treeId) sourceChanged();
  const adminUrl = deps.adminUrl(source.infraProfile);
  if (!adminUrl && (source.databaseExpected || needsDatabase(job.sourceType))) schemaUnavailable();
  const databaseSource = adminUrl ? await currentSource(deps, job) : null;
  if (adminUrl && databaseSource) checkPgAdmin(databaseSource, adminUrl);
  const snapshot = adminUrl && databaseSource ? await db.captureSchemaSnapshot(adminUrl, databaseSource, migrations, signal) : null;
  if (job.sourcePin) postgres.assertSourceSchema(snapshot, job.sourcePin.schemaRef);
  if (!snapshot && (source.databaseExpected || databaseSource?.databaseExpected)) schemaUnavailable();
  if (snapshot && !needsDatabase(job.sourceType)) {
    throw new ApiError(409, "app_copy_schema_unsupported", "The source retains a database schema incompatible with its current app type.");
  }
  if (snapshot && !deps.adminUrl(resources.targetInfraProfile ?? null)) schemaUnavailable();
  return {treeId, migrations, snapshot};
}

async function advance(deps: CopyRunnerDeps, job: CopyJob, lease: string, signal: AbortSignal): Promise<CopyJob> {
  const { store, git, db } = deps;
  const { id, stage, resources } = job;
  const checkpoint = (next: CopyStage, data: CopyResources = {}, snapshot?: postgres.SchemaSnapshot) =>
    store.checkpoint(id, lease, next, data, snapshot);
  const source = await currentSource(deps, job);
  signal.throwIfAborted();

  switch (stage) {
    case "queued": {
      const pin = job.sourcePin ? {commitSha:job.sourcePin.sha} : await git.pinSource(source, signal);
      return checkpoint("snapshot_pinned", {
        sourceCommitSha: pin.commitSha, sourceOrgId: source.orgId, sourceSlug: source.slug,
        sourceDatabaseExpected: source.databaseExpected,
        sourceInfraProfile: source.infraProfile, sourceGitOwner: git.sourceOwner(source),
        targetInfraProfile: deps.targetProfile(job.targetOrgId), targetGitOwner: git.targetOwner(job.targetOrgId),
      });
    }
    case "snapshot_pinned": {
      const {treeId, migrations, snapshot} = await inspectSource(deps, job, source, signal);
      const applied = new Set(snapshot?.migrations.map(m => m.name));
      const pendingMigrationNames = migrations.map(m => m.name).filter(name => !applied.has(name));
      return checkpoint("snapshot_validated", {
        treeId, ...(needsDatabase(job.sourceType) ? { pendingMigrationNames } : {}),
        ...(snapshot ? {snapshotRef:id, snapshotChecksum:postgres.schemaSnapshotDigest(snapshot)} : {}),
      }, snapshot ?? undefined);
    }
    case "snapshot_validated": {
      const snapshot = await artifact(deps, job, lease);
      const targetDatabase = snapshot ? currentDatabase(deps, job).pin : undefined;
      const transfer = await git.transfer(source, expected(resources.sourceCommitSha), gitTarget(job), expected(resources.treeId), signal);
      return checkpoint("git_ready", { ...transfer, ...(targetDatabase ? { targetDatabase } : {}) });
    }
    case "git_ready": {
      const snapshot = await artifact(deps, job, lease);
      if (snapshot) {
        const { target, adminUrl } = reservedDatabase(deps, job);
        await db.restoreSchemaSnapshot(adminUrl, target, id, snapshot, signal);
      }
      return checkpoint("schema_ready", {schemaProvisioned: !!snapshot});
    }
    case "schema_ready": {
      await git.verifyTarget(gitTarget(job), expected(resources.targetCommitSha), signal);
      const snapshot = await artifact(deps, job, lease);
      if (snapshot) {
        const { target, adminUrl } = reservedDatabase(deps, job);
        await db.verifySchemaSnapshot(adminUrl, target, id, snapshot, signal);
      }
      return checkpoint("verified");
    }
    case "verified":
      if (job.sourcePin) await inspectSource(deps, job, source, signal);
      if (resources.snapshotRef) reservedDatabase(deps, job);
      return store.publish(id, lease);
    default:
      throw new ApiError(409, "app_copy_invalid_checkpoint", "Unexpected copy checkpoint.");
  }
}

async function cleanup(deps: CopyRunnerDeps, job: CopyJob, lease: string, signal: AbortSignal) {
  const { resources } = job;
  // A verified snapshot precedes the first Git mutation. A committed Git
  // result and a schema artifact precede the first database mutation.
  const tasks: Promise<unknown>[] = [];
  if (resources.targetCommitSha && resources.snapshotRef) {
    const { target, adminUrl } = reservedDatabase(deps, job);
    tasks.push(deps.db.cleanupSchemaSnapshot(adminUrl, target, job.id, signal));
  }
  if (resources.treeId) tasks.push(deps.git.cleanup(gitTarget(job), signal));
  const results = await Promise.allSettled(tasks);
  if (results.some(result => result.status === "rejected")) throw new Error("Copy cleanup incomplete.");
  await deps.store.markCleaned(job.id, lease);
}

async function notifyPublished(deps: CopyRunnerDeps, job: CopyJob, limit: number) {
  const remaining = limit - Date.now();
  if (deps.onPublished && remaining > 0) {
    await deps.onPublished(job.targetAppId, AbortSignal.timeout(remaining)).catch(() => undefined);
  }
}

export async function runAppCopyTick(deps: CopyRunnerDeps, deadline: number): Promise<void> {
  const { store } = deps;
  if (deadline - Date.now() < STAGE_BUDGET + COMMIT_MARGIN) return;
  const job = await store.claim(new Date(), new Date(deadline));
  if (!job?.leaseToken || !job.leaseUntil) return;
  const lease = job.leaseToken;
  const limit = Math.min(deadline, Date.parse(job.leaseUntil));
  let current = job;
  try {
    while (limit - Date.now() >= STAGE_BUDGET + COMMIT_MARGIN) {
      const signal = AbortSignal.timeout(STAGE_BUDGET);
      if (current.status === "cleanup_pending") return await cleanup(deps, current, lease, signal);
      current = await advance(deps, current, lease, signal);
      if (current.status === "succeeded") return await notifyPublished(deps, current, limit);
    }
    await store.retry(current.id, lease, new Date());
  } catch (error) {
    if (error instanceof CopyLeaseLost) return;
    // A publish/checkpoint may have committed even if the response was lost.
    // Read the durable state before deciding if compensation is safe.
    const persisted = await store.get(current.id);
    if (persisted?.status === "succeeded") return await notifyPublished(deps, persisted, limit);
    if (!persisted || persisted.leaseToken !== lease) return;
    const code = error instanceof ApiError ? error.code : "";
    try {
      if (persisted.status === "cleanup_pending") {
        await store.retry(persisted.id, lease, new Date(Date.now() + 60_000));
      } else if (PERMANENT_ERRORS.has(code) || persisted.attempts >= STAGE_ATTEMPTS) {
        await store.fail(persisted.id, lease,
          PERMANENT_ERRORS.has(code) || RETRYABLE_ERRORS.has(code) ? code : "app_copy_retry_exhausted",
          new Date(Date.now() + (persisted.resources.treeId ? 60_000 : 0)));
      } else {
        await store.retry(persisted.id, lease, new Date(Date.now() + 5_000 * Math.max(1, persisted.attempts)));
      }
    } catch (transitionError) {
      if (!(transitionError instanceof CopyLeaseLost)) throw transitionError;
    }
  }
}
