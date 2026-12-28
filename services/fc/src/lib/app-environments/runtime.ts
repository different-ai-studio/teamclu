import type { OperationFence } from "./operations.js";
import { environmentUnavailable, type Target } from "./resolve.js";
import { resourceTarget, type ResourceTarget } from "./resources.js";

/** Only upload and finalize have a deploy owner. Preflight reads a plain
 * snapshot, then checks the revision when it acquires the operation. */
export async function resolveRuntimeTarget(target: Target, fence: OperationFence,
  deploymentId: string | null = null, db?: Parameters<typeof resourceTarget>[2],
  env = process.env, observed?: Parameters<typeof resourceTarget>[4]): Promise<ResourceTarget> {
  if (!fence?.token || !fence.attemptId || fence.appId !== target.appId ||
      fence.environmentId !== target.environmentId || (deploymentId && deploymentId !== fence.attemptId)) {
    environmentUnavailable();
  }
  return resourceTarget(target, deploymentId, db, env, observed, fence);
}
