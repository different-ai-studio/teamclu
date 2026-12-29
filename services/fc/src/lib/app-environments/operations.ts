import { lifecycleRpc } from "../app-lifecycle.js";
import { ApiError } from "../http-utils.js";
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
    rpc,
    async read(row: any, runtime = false) {
      const current = await rpc(runtime ? "runtime" : "read");
      if (!current.revision || !current.projection?.environment_code) environmentUnavailable();
      if (current.operation) validate(current.operation);
      Object.assign(row, current.projection);
      return current;
    },
    async beginEnvironmentOperation(kind: "deploy" | "undeploy", expectedRevision: string, idempotencyKey: string,
      deploy?: { token: string; attemptId: string; revision: string; gitCommitSha?: string }) {
      const fence = await rpc("begin", { kind, expectedRevision, idempotencyKey, ...deploy });
      validate(fence);
      if (deploy && (fence.token !== deploy.token || fence.attemptId !== deploy.attemptId)) environmentUnavailable();
      return fence;
    },
    async transition(action: Transition, fence: OperationFence, input: object = {}) {
      validate(fence);
      return rpc(action, { ...input, ...fence });
    },
  };
}

export type EnvironmentOperations = ReturnType<typeof environmentOperations>;
