export type CopyStatus = "queued" | "running" | "cleanup_pending" | "failed" | "succeeded";
export type CopyStage = "queued" | "snapshot_pinned" | "snapshot_validated" | "git_ready" | "schema_ready" | "verified" | "cleanup" | "complete";

export interface CopyRequest {
  userId: string;
  sourceAppId: string;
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
  errorCode?: string;
}

export interface CopyResources {
  sourceCommitSha?: string;
  sourceOrgId?: string;
  sourceSlug?: string;
  sourceInfraProfile?: string | null;
  sourceGitOwner?: string;
  targetInfraProfile?: string | null;
  targetGitOwner?: string;
  snapshotRef?: string;
  snapshotChecksum?: string;
  remoteUrl?: string;
  targetCommitSha?: string;
  treeId?: string;
  schemaProvisioned?: boolean;
}

export interface CopyJob extends CopyRequest {
  id: string;
  status: CopyStatus;
  stage: CopyStage;
  targetAppId: string;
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
