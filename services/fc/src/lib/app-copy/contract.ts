import type { PgReservation } from "../provisioning/pg-name.js";
import type { AppMigration } from "../provisioning/app-migrations.js";

export type CopyStatus = "queued" | "running" | "cleanup_pending" | "failed" | "succeeded";
export type CopyStage = "queued" | "snapshot_pinned" | "snapshot_validated" | "git_ready" | "schema_ready" | "verified" | "cleanup" | "complete";

export interface CopyRequest {
  userId: string;
  sourceAppId: string;
  appEnvironmentId?: string;
  targetTeamId: string;
  name: string;
  idempotencyKey: string;
  sharedContentConfirmed: boolean;
}

export interface CopyJobView {
  id: string;
  status: CopyStatus;
  stage: CopyStage;
  targetAppId?: string;
  source?: Pick<CopySourcePin, "appEnvironmentId" | "branch" | "sha" | "tree" | "servingSha">;
  errorCode?: string;
}

export interface CopyResources {
  sourceCommitSha?: string;
  sourceOrgId?: string;
  sourceSlug?: string;
  sourceDatabaseExpected?: boolean;
  pendingMigrationNames?: string[];
  sourceInfraProfile?: string | null;
  sourceGitOwner?: string;
  targetInfraProfile?: string | null;
  targetDatabase?: PgReservation;
  targetGitOwner?: string;
  snapshotRef?: string;
  snapshotChecksum?: string;
  remoteUrl?: string;
  targetCommitSha?: string;
  treeId?: string;
  schemaProvisioned?: boolean;
}

export interface CopyScope extends GitCopySource {
  appEnvironmentId: string;
  bindingRevision: string;
  branch: string;
  servingSha: string | null;
  sourceType: string;
  databaseExpected: boolean;
  slug: string;
  infraProfile: string | null;
  functionNamingMode: string;
}

export interface CopySourcePin extends CopyScope {
  repositoryId: string;
  sha: string;
  tree: string;
  schemaRef: string | null;
}

export interface CopyJob extends CopyRequest {
  sourcePin?: CopySourcePin;
  id: string;
  status: CopyStatus;
  stage: CopyStage;
  targetAppId: string;
  targetNamingMode?: "environment_code" | "app_code" | null;
  targetEnvironmentId?: string | null;
  targetWorkspaceId: string;
  targetOrgId: string;
  targetActorId: string;
  targetSlug: string;
  sourceType: string;
  resources: CopyResources;
  attempts: number;
  leaseToken: string | null;
  leaseUntil: string | null;
  errorCode?: string;
}

export interface GitCopySource {
  branch?: string;
  repositoryId?: string;
  appId: string;
  orgId: string;
  gitRemoteUrl: string | null;
  gitAuthKind: string | null;
}

export interface GitCopyTarget {
  appId: string;
  orgId: string;
  jobId: string;
  owner: string;
}

export interface CopyGit {
  sourceOwner(source: GitCopySource): string;
  targetOwner(orgId: string): string;
  pinSource(source: GitCopySource, signal?: AbortSignal): Promise<{defaultBranch: string; commitSha: string; repositoryId?: string}>;
  inspectSource(source: GitCopySource, sha: string, signal?: AbortSignal): Promise<{treeId: string; migrations: AppMigration[]}>;
  transfer(source: GitCopySource, sha: string, target: GitCopyTarget, tree: string, signal?: AbortSignal): Promise<{
    treeId: string; targetCommitSha: string; remoteUrl: string;
  }>;
  verifyTarget(target: GitCopyTarget, commitSha: string, signal?: AbortSignal): Promise<void>;
  cleanup(target: GitCopyTarget, signal?: AbortSignal): Promise<void>;
}
