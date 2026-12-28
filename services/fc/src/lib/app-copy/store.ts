import { captureCopySource } from "./environment-source.js";
import type { CopyGit, CopyScope, CopySourcePin } from "./contract.js";
import { environmentPilotEnabled } from "../app-environments/access.js";
import { resourceTarget } from "../app-environments/resources.js";
import { environmentUnavailable } from "../app-environments/resolve.js";
import { readFunctionNamingMode } from "../apps-function-identity.js";
import { ApiError } from "../http-utils.js";
import { slugify } from "../supabase-repo/shared.js";
import type { SchemaSnapshot } from "./postgres-snapshot.js";
import type { CopySource } from "./runner.js";
import type { CopyJob, CopyRequest, CopyResources, CopyStage, CopyStatus } from "./contract.js";

interface StoreResponse {
  data: unknown;
  error: { code?: string; message?: string } | null;
}

interface CopyStoreClient {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<StoreResponse>;
  from(table: "app_copy_jobs"): {
    select(columns: string): {
      eq(column: "id", value: string): { maybeSingle(): PromiseLike<StoreResponse> };
    };
  };
}

interface CopyRow {
  id: string;
  user_id: string;
  source_app_id: string;
  source_type: string;
  source_pin?: CopySourcePin;
  target_team_id: string;
  target_org_id: string;
  target_actor_id: string;
  target_app_id: string;
  target_naming_mode: CopyJob["targetNamingMode"];
  target_environment_id: string | null;
  target_workspace_id: string;
  target_slug: string;
  name: string;
  idempotency_key: string;
  status: CopyStatus;
  stage: CopyStage;
  resources: CopyResources;
  attempts: number;
  lease_token: string | null;
  lease_until: string | null;
  error_code: string | null;
}

export class CopyLeaseLost extends Error {
  constructor() {
    super("Copy job lease is no longer held.");
  }
}

function jobFrom(data: unknown): CopyJob | null {
  const row = (Array.isArray(data) ? data[0] : data) as CopyRow | null | undefined;
  if (!row?.id) return null;
  return {
    id: row.id,
    userId: row.user_id,
    sourceAppId: row.source_app_id,
    sourceType: row.source_type,
    ...(row.source_pin && {sourcePin: row.source_pin, appEnvironmentId: row.source_pin.appEnvironmentId}),
    targetTeamId: row.target_team_id,
    targetOrgId: row.target_org_id,
    targetActorId: row.target_actor_id,
    targetAppId: row.target_app_id,
    targetNamingMode: row.target_naming_mode,
    targetEnvironmentId: row.target_environment_id,
    targetWorkspaceId: row.target_workspace_id,
    targetSlug: row.target_slug,
    name: row.name,
    idempotencyKey: row.idempotency_key,
    sharedContentConfirmed: true,
    status: row.status,
    stage: row.stage,
    resources: row.resources,
    attempts: row.attempts,
    leaseToken: row.lease_token,
    leaseUntil: row.lease_until,
    ...(row.error_code ? { errorCode: row.error_code } : {}),
  };
}

function requireJob(data: unknown): CopyJob {
  const job = jobFrom(data);
  if (!job) throw new Error("Copy job record missing.");
  return job;
}

function read({ data, error }: StoreResponse): unknown {
  if (!error) return data;
  switch (error.message) {
    case "app_environment_required":
      throw new ApiError(409, "app_environment_required", "Select the source application environment.");
    case "lifecycle_conflict":
      throw new ApiError(409, "lifecycle_conflict", "Another lifecycle operation is active.");
    case "app_copy_source_not_found":
      throw new ApiError(404, "app_copy_source_not_found", "Source app not found.");
    case "app_copy_not_authorized":
      throw new ApiError(403, "app_copy_not_authorized", "Not authorized to copy to this team.");
    case "app_copy_unmanaged_source":
      throw new ApiError(400, "app_copy_unmanaged_source", "Only TeamClu-managed repositories can be copied.");
    case "app_copy_idempotency_conflict":
      throw new ApiError(409, "app_copy_idempotency_conflict", "This key was used for a different request.");
    case "app_copy_pending_database_mode":
      throw new ApiError(409, "app_copy_pending_database_mode", "Deploy the current app database type before copying.");
    case "app_copy_invalid_checkpoint":
    case "app_copy_immutable_resources":
      throw new ApiError(409, "app_copy_invalid_checkpoint", "Invalid copy job checkpoint.");
    case "app_copy_snapshot_invalid":
      throw new ApiError(409, "app_copy_snapshot_invalid", "Stored copy snapshot could not be verified.");
    case "app_copy_source_changed":
      throw new ApiError(409, "app_copy_source_changed", "Source app configuration changed during copying.");
    case "app_copy_lease_lost":
      throw new CopyLeaseLost();
    default:
      if (error.code === "23505" && (error.message === "app_copy_name_conflict"
          || /\bapps_(?:org|team)_slug_uniq\b/.test(error.message ?? ""))) {
        throw new ApiError(409, "app_copy_name_conflict", "The target app name is already in use.");
      }
      throw new Error("Copy job storage operation failed.");
  }
}

export class CopyStore {
  constructor(private readonly client: CopyStoreClient, private readonly env: NodeJS.ProcessEnv = process.env, private readonly git?: CopyGit) {}

  async enqueue(request: CopyRequest): Promise<CopyJob> {
    if (this.git || request.appEnvironmentId) {
      const probe = async (pin: CopySourcePin | null) => read(await this.client.rpc("app_copy_scope", {
        p_user: request.userId, p_app: request.sourceAppId, p_team: request.targetTeamId,
        p_key: request.idempotencyKey, p_name: request.name, p_slug: slugify(request.name),
        p_environment: request.appEnvironmentId ?? null, p_pin: pin,
      })) as {job?: CopyRow; source?: CopyScope};
      const {job,source} = await probe(null);
      if (job) return requireJob(job);
      if (!this.git || !source || source.appId !== request.sourceAppId ||
          (request.appEnvironmentId && request.appEnvironmentId !== source.appEnvironmentId)) environmentUnavailable();
      const resolved = await this.resolveSource(request.sourceAppId, {...source,environmentId:source.appEnvironmentId});
      const pin = await captureCopySource(source, resolved, this.git, this.env);
      return requireJob((await probe(pin)).job);
    }
    return requireJob(read(await this.client.rpc("app_copy_enqueue", {
      p_user: request.userId, p_app: request.sourceAppId, p_team: request.targetTeamId,
      p_key: request.idempotencyKey, p_name: request.name, p_slug: slugify(request.name),
    })));
  }

  async authorize(userId: string, appId: string, targetTeamId: string, job?: CopyJob): Promise<boolean> {
    if (job?.sourcePin) {
      return read(await this.client.rpc("app_copy_status_authorized", {p_id:job.id,p_user:userId})) === true;
    }
    return read(await this.client.rpc("app_copy_authorized", {
      p_user: userId, p_app: appId, p_team: targetTeamId,
    })) === true;
  }

  async listTargets(userId: string, appId: string, cursor: string | null, limit: number) {
    const rows = read(await this.client.rpc("app_copy_targets", {
      p_user: userId, p_app: appId, p_after: cursor, p_limit: limit + 1,
    })) as Array<{ id: string; name: string }>;
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? items.at(-1)?.id ?? null : null };
  }

  async get(id: string): Promise<CopyJob | null> {
    return jobFrom(read(await this.client.from("app_copy_jobs").select("*").eq("id", id).maybeSingle()));
  }

  async claim(_now: Date, leaseUntil: Date): Promise<CopyJob | null> {
    return jobFrom(read(await this.client.rpc("app_copy_claim", { p_until: leaseUntil.toISOString() })));
  }

  async sweepExpiredSnapshots(): Promise<void> {
    read(await this.client.rpc("app_copy_sweep_expired_snapshots", {}));
  }

  async source(id: string, job?: CopyJob): Promise<CopySource | null> {
    if (job?.sourcePin) {
      if (!environmentPilotEnabled(id)) throw new ApiError(403, "app_copy_not_authorized", "Source pilot disabled.");
      const scope = read(await this.client.rpc("app_copy_checked_source", {p_id:job.id,p_user:job.userId})) as CopyScope;
      if (!scope || scope.appEnvironmentId !== job.sourcePin.appEnvironmentId) environmentUnavailable();
      return this.resolveSource(id, {...scope,environmentId:scope.appEnvironmentId,repositoryId:job.sourcePin.repositoryId});
    }
    const source = read(await this.client.rpc("app_copy_worker_source", {p_app: id})) as
      (CopySource & { environmentId?: string | null; functionNamingMode?: string }) | null;
    if (!source) return null;
    return this.resolveSource(id, source);
  }

  private async resolveSource(id: string, source: CopySource & {environmentId?: string | null; functionNamingMode?: string}): Promise<CopySource> {
    if (source.appId !== id) environmentUnavailable();
    const mode = readFunctionNamingMode(source.functionNamingMode);
    const { environmentId } = source;
    if (environmentId == null) {
      if (mode === "environment_code") environmentUnavailable();
      return source;
    }
    const { database, schema, role, reader, databasePin } = await resourceTarget({ appId: id, environmentId, mode: "active" },
      null, this.client, this.env, { slug: source.slug, org_id: source.orgId,
        infra_profile: source.infraProfile, function_naming_mode: mode });
    return { ...source, resources: { appId: id, orgId: source.orgId, environmentId, functionNamingMode: mode,
      database, schema, role, reader, databasePin } };
  }

  async snapshot(id: string, leaseToken: string): Promise<SchemaSnapshot | null> {
    return read(await this.client.rpc("app_copy_worker_snapshot", {p_id: id, p_token: leaseToken})) as SchemaSnapshot | null;
  }

  async checkpoint(id: string, leaseToken: string, stage: CopyStage, resources: CopyResources, snapshot?: SchemaSnapshot): Promise<CopyJob> {
    return requireJob(read(await this.client.rpc("app_copy_worker_checkpoint", {
      p_id: id, p_token: leaseToken, p_stage: stage, p_resources: resources, p_snapshot: snapshot ?? null,
    })));
  }

  async publish(id: string, leaseToken: string): Promise<CopyJob> {
    return requireJob(read(await this.client.rpc("app_copy_worker_publish", { p_id: id, p_token: leaseToken })));
  }

  async fail(id: string, leaseToken: string, errorCode: string, nextRun?: Date): Promise<CopyJob> {
    return this.transition(id, leaseToken, "fail", errorCode, nextRun?.toISOString() ?? null);
  }

  async retry(id: string, leaseToken: string, nextRun: Date): Promise<CopyJob> {
    return this.transition(id, leaseToken, "retry", null, nextRun.toISOString());
  }

  async markCleaned(id: string, leaseToken: string): Promise<CopyJob> {
    return this.transition(id, leaseToken, "cleaned", null, null);
  }

  private async transition(
    id: string, leaseToken: string, action: "fail" | "retry" | "cleaned", errorCode: string | null, nextRun: string | null,
  ): Promise<CopyJob> {
    return requireJob(read(await this.client.rpc("app_copy_transition", {
      p_id: id, p_token: leaseToken, p_action: action, p_error: errorCode, p_next_run: nextRun,
    })));
  }
}
