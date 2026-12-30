import { fcEnabled } from "./fc-state.js";
import { usesPrivateFcOrigin } from "../apps-origin-auth.js";
import { isZipArtifact } from "./archive-evidence.js";
import { isEnvironmentRepositoryId } from "../app-platform/deps.js";
import { ApiError } from "../http-utils.js";
import { uuid } from "./inventory.js";
import { environmentUnavailable } from "./resolve.js";
import type { AppTarget, EnvironmentDeploymentAttempt, EnvironmentDeploymentPage, ReleaseManifest, SourcePin } from "../repository-contract.js";
import { isBindingRevision } from "./access.js";
import { validEnvironmentBranch } from "./create.js";

const sha = /^sha256:[0-9a-f]{64}$/;
const git = /^[0-9a-f]{40}$/;
const image = /^[a-z0-9.-]+(:[0-9]+)?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/;
const matches = (value: unknown, pattern: RegExp) => typeof value === "string" && pattern.test(value);

function invalid(): never {
  throw new ApiError(400, "validation_failed", "Invalid release evidence");
}

function exact(value: object, keys: string[]) {
  if (!value || Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) invalid();
}

export function validateSource(pin: SourcePin, appId: string, environmentId: string) {
  exact(pin, ["appId", "appEnvironmentId", "repositoryId", "branch", "bindingRevision", "commitSha", "treeSha"]);
  if (pin.appId !== appId || pin.appEnvironmentId !== environmentId || !isBindingRevision(pin.bindingRevision)
    || !isEnvironmentRepositoryId(pin.repositoryId)
    || typeof pin.branch !== "string" || !validEnvironmentBranch(pin.branch)
    || !matches(pin.commitSha, git) || !matches(pin.treeSha, git)) invalid();
}

// The database hashes JSONB in a fixed order after checking the sorted key
// list. Do not include an upload URL, operation token or environment values.
export function normalizeRelease(m: ReleaseManifest, appId: string, environmentId: string): ReleaseManifest {
  exact(m, ["source", "buildInputDigest", "declarationDigest", "migrationDigest", "artifact", "configKeys"]);
  validateSource(m.source, appId, environmentId);
  if (m.artifact?.kind !== "zip") exact(m.artifact, ["kind", "locator", "digest"]);
  const { kind, locator, digest } = m.artifact;
  if (![m.buildInputDigest, m.declarationDigest, m.migrationDigest, digest].every(d => matches(d, sha))
    || !(kind === "zip" && isZipArtifact(m.artifact) && locator.includes("/app-releases/" + appId + "/")
      || kind === "container" && matches(locator, image) && locator.endsWith("@" + digest))
    || /(^|\/)\.{1,2}(\/|$)/.test(locator)
    || !Array.isArray(m.configKeys) || new Set(m.configKeys).size !== m.configKeys.length
    || m.configKeys.some(k => !matches(k, /^[A-Za-z_][A-Za-z0-9_]*$/))) invalid();
  return { ...m, configKeys: [...m.configKeys].sort() };
}

type ReleaseStore = {rpc(name: string, args: object): Promise<{data?: unknown; error?: {code?: string} | null} | undefined>};

// This is a consuming claim, never a dry run. B1 stale operation recovery
// and environment purges must not claim or delete a sealed object.
export async function canReclaimRelease(store: ReleaseStore, appId: string, releaseId: string) {
  const result = await store.rpc("claim_release_reclaim", {p_app: appId, p_release: releaseId});
  return !result?.error && result?.data === true;
}

function safeBranch(value: unknown) {
  return value === null || (typeof value === "string" && validEnvironmentBranch(value));
}

function summary(row: EnvironmentDeploymentAttempt, target: AppTarget): EnvironmentDeploymentAttempt {
  if (row?.appEnvironmentId !== target.appEnvironmentId) environmentUnavailable();
  const {appEnvironmentId, attemptId, generation, status, serving, createdAt, finishedAt,
    releaseId, manifestDigest, branch, gitCommitSha, artifactDigest} = row;
  const timestamp = (value: string) => typeof value === "string" && Number.isFinite(Date.parse(value));
  if (!matches(attemptId, uuid) || !isBindingRevision(generation) || typeof serving !== "boolean" ||
      !["pending", "running", "succeeded", "failed", "cancelled"].includes(status) ||
      !timestamp(createdAt) || (finishedAt !== null && !timestamp(finishedAt)) ||
      (releaseId !== null && !matches(releaseId, uuid)) || !safeBranch(branch) ||
      (gitCommitSha !== null && !matches(gitCommitSha, /^[0-9a-f]{40}([0-9a-f]{24})?$/)) ||
      [manifestDigest, artifactDigest].some(value => value !== null && !matches(value, sha))) environmentUnavailable();
  return {appEnvironmentId, attemptId, generation, status, serving, createdAt, finishedAt,
    releaseId, manifestDigest, branch, gitCommitSha, artifactDigest};
}

export async function deploymentHistory(store: ReleaseStore, userId: string, target: AppTarget,
  limit: number, cursor: string | null): Promise<EnvironmentDeploymentPage> {
  const result = await store.rpc("environment_deployment_history", {
    p_user:userId, p_app:target.appId, p_environment:target.appEnvironmentId, p_limit:limit, p_cursor:cursor,
  });
  const code = result?.error?.code;
  if (code === "PT400") throw new ApiError(400, "validation_failed", "Invalid deployment page");
  if (code === "PT403") throw new ApiError(403, "forbidden", "Deployment history denied");
  if (code === "PT404") throw new ApiError(404, "not_found", "App environment not found");
  if (result?.error || !result?.data) environmentUnavailable();
  const page = result.data as EnvironmentDeploymentPage;
  const {name, branch, bindingRevision, nextCursor} = page;
  if (typeof name !== "string" || !safeBranch(branch) || !isBindingRevision(bindingRevision) ||
      !Array.isArray(page.items) || page.items.length > limit) environmentUnavailable();
  const items = page.items.map(row => summary(row, target));
  const servingAttempt = page.servingAttempt === null ? null : summary(page.servingAttempt, target);
  if ((servingAttempt && (!servingAttempt.serving || servingAttempt.status !== "succeeded")) ||
      items.some(row => row.serving !== (row.attemptId === servingAttempt?.attemptId)) ||
      (nextCursor !== null && (items.length !== limit || nextCursor !== items.at(-1)?.attemptId ||
        nextCursor === cursor))) environmentUnavailable();
  if (usesPrivateFcOrigin() && fcEnabled({ appId: target.appId, environmentId: target.appEnvironmentId }, "rollback")) {
    const rows = servingAttempt ? [...items, servingAttempt] : items;
    const statuses = await Promise.resolve(store.rpc("fc_rollback_status", {
      p_user: userId, p_app: target.appId, p_environment: target.appEnvironmentId, p_deployments: rows.map(row => row.attemptId),
    })).catch(() => undefined);
    for (const row of rows) {
      const status = statuses?.error?.code === "PT403" ? "admin_required" :
        !statuses?.error && (statuses?.data as Record<string, string> | undefined)?.[row.attemptId];
      row.rollbackAvailable = status === "available" && row.status === "succeeded" && !row.serving && !!servingAttempt;
      row.unavailableReason = row.rollbackAvailable ? null : row.serving ? "serving" :
        status && ["admin_required", "protected_environment", "busy", "config_changed", "version_unavailable"].includes(status)
          ? status : "version_unavailable";
    }
  }
  return {appId: target.appId, appEnvironmentId: target.appEnvironmentId, name, branch, bindingRevision,
    items, servingAttempt, nextCursor};
}
