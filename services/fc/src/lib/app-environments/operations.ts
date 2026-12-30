import { usesPrivateFcOrigin } from "../apps-origin-auth.js";
import { fcOperations } from "./fc-state.js";
import { isZipArtifact, type ZipArtifact } from "./archive-evidence.js";
import { lifecycleRpc } from "../app-lifecycle.js";
import { ApiError } from "../http-utils.js";
import type { ReleaseManifest, SourcePin } from "../repository-contract.js";
import { normalizeRelease, validateSource } from "./releases.js";
import { isBindingRevision } from "./access.js";
import { environmentUnavailable, type Target } from "./resolve.js";

export type OperationFence = {
  appId: string; environmentId: string; operationId: string; generation: string;
  attemptId: string | null; token: string | null;
};
type Client = { rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }> };
type Transition = "assert" | "cancel" | "upload" | "uploaded" | "rejectUpload" | "building" | "buildFailed" | "claim" | "finish";

export function environmentOperations(db: Client, user: string, target: Target) {
  const { appId, environmentId } = target;
  if (!user || target.mode !== "active" || !environmentId) environmentUnavailable();

  function validate(f: OperationFence | null): asserts f is OperationFence {
    if (!f || f.appId !== appId || f.environmentId !== environmentId || !f.operationId ||
        !isBindingRevision(f.generation) || f.generation === "0") {
      throw new ApiError(409, "stale_environment_operation", "Invalid environment operation");
    }
  }

  async function rpc(action: string, input: object = {}) {
    const data = await lifecycleRpc(db, "environment_operation", {
      p_user: user, p_app: appId, p_environment: environmentId, p_action: action, p_input: input,
    });
    if (data == null) environmentUnavailable();
    return data;
  }

  return {
    ...fcOperations(db, appId, environmentId),
    rpc,
    async read(row: any, runtime = false, deploy = false) {
      // Retain the old admin path during rollout. Only deployment call sites
      // may retry a permission denial against the narrower writer projection.
      const current = await rpc(runtime ? "runtime" : "read").catch(error => {
        if (!deploy || runtime || !(error instanceof ApiError) || error.statusCode !== 403) throw error;
        return rpc("deployRead");
      });
      if (!current.revision || !current.projection?.environment_code) environmentUnavailable();
      if (current.operation) validate(current.operation);
      if (current.snapshot?.fcRelease) current.fcRequestHash = current.snapshot.fcRequestHash;
      Object.assign(row, current.projection);
      return current;
    },
    async beginEnvironmentOperation(kind: "deploy" | "undeploy", expectedRevision: string, idempotencyKey: string,
      deploy?: { token: string; attemptId: string; revision: string; gitCommitSha?: string; sourcePin?: SourcePin }, versioned = false) {
      const input = { kind, expectedRevision, idempotencyKey, ...deploy };
      if (deploy?.sourcePin !== undefined) validateSource(deploy.sourcePin, appId, environmentId);
      if (kind === "undeploy" && versioned && (process.env.APPS_FC_SINGLE_WRITER !== "true" || !usesPrivateFcOrigin())) environmentUnavailable();
      const fence = kind === "undeploy" && versioned ? await lifecycleRpc(db, "begin_fc_uninstall", {
        p_user: user, p_app: appId, p_environment: environmentId, p_input: input,
      }) : deploy?.sourcePin ? await lifecycleRpc(db, versioned ? "begin_fc_release" : "begin_environment_release", {
        p_user: user, p_app: appId, p_environment: environmentId, p_input: input,
      }) : await rpc("begin", input);
      validate(fence);
      if (deploy && (fence.token !== deploy.token || fence.attemptId !== deploy.attemptId)) environmentUnavailable();
      return fence;
    },
    async releaseArchiveBinding(fence: OperationFence, recovery: ZipArtifact | null = null) {
      validate(fence);
      if (!fence.attemptId || !fence.token) environmentUnavailable();
      const data = await lifecycleRpc(db, "release_archive_binding", {
        p_user: user, p_app: appId, p_environment: environmentId, p_fence: fence, p_recovery: recovery,
      });
      if (data?.artifact === null && recovery === null) return null;
      if (!isZipArtifact(data?.artifact)) environmentUnavailable();
      return data.artifact as ZipArtifact;
    },
    async sealRelease(fence: OperationFence, manifest: ReleaseManifest, configRevision: string | null, inputs?: {declaration:string; migrations:string}): Promise<{ releaseId: string }> {
      validate(fence);
      if (!fence.attemptId || !fence.token || (configRevision !== null && !configRevision)) environmentUnavailable();
      const data = await lifecycleRpc(db, inputs ? "seal_release_inputs" : "seal_release", {
        ...(inputs && {p_declaration:inputs.declaration,p_migrations:inputs.migrations}),
        p_user: user, p_app: appId, p_environment: environmentId, p_fence: fence,
        p_manifest: normalizeRelease(manifest, appId, environmentId), p_config_revision: configRevision,
      });
      if (typeof data?.releaseId !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(data.releaseId)) {
        environmentUnavailable();
      }
      return { releaseId: data.releaseId };
    },
    async fcReconcile(fence: OperationFence, step: "read" | "dispatched" | "prepare" | "rejected", requestHash: string,
      digest: string | null = null) {
      validate(fence);
      return lifecycleRpc(db, "fc_alias_dispatch", {
        p_user: user, p_app: appId, p_environment: environmentId, p_fence: fence,
        p_step: step === "rejected" ? "refused" : step, p_hash: requestHash, p_digest: digest,
      });
    },
    async fcSwitch(fence: OperationFence, step: import("./fc-adopt.js").Step | "finish" | "not_written", input: object) {
      validate(fence);
      return lifecycleRpc(db, "fc_switch", {
        p_user: user, p_app: appId, p_environment: environmentId, p_fence: fence, p_step: step, p_input: input,
      });
    },
    async baseline(fence: OperationFence, step: import("./fc-adopt.js").Step, input: object) {
      validate(fence);
      if (!fence.attemptId || !fence.token) environmentUnavailable();
      return lifecycleRpc(db, "fc_baseline", {
        p_user: user, p_app: appId, p_environment: environmentId, p_fence: fence, p_step: step, p_input: input,
      });
    },
    async claimFc(fence: OperationFence, input: object) {
      validate(fence);
      const result = await lifecycleRpc(db, "fc_candidate", {
        p_user: user, p_app: appId, p_environment: environmentId, p_fence: fence, p_step: "claim", p_input: input,
      });
      if (!result?.fcCandidate) environmentUnavailable();
      return result;
    },
    async fcCandidate(fence: OperationFence, step: "latest" | "reserve" | "bound" | "candidate",
      input: { target: import("./fc-state.js").FcTarget; releaseId: string; requestHash: string;
        artifact: ZipArtifact; versionId?: string; evidence?: import("./fc-evidence.js").FcEvidence }) {
      validate(fence);
      if (!fence.attemptId || !fence.token || input.target.appId !== appId ||
          input.target.environmentId !== environmentId) environmentUnavailable();
      const result = await lifecycleRpc(db, "fc_candidate", {
        p_user: user, p_app: appId, p_environment: environmentId, p_fence: fence, p_step: step, p_input: input,
      });
      if (!result || (step !== "latest" && step !== "reserve" && (result.state !== step || result.versionId !== input.versionId)))
        environmentUnavailable();
      return result;
    },
    async transition(action: Transition, fence: OperationFence, input: object = {}) {
      validate(fence);
      return rpc(action, { ...input, ...fence });
    },
  };
}

export type EnvironmentOperations = ReturnType<typeof environmentOperations>;
