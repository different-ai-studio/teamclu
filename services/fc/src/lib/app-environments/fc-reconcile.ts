import type { FcVersions } from "../app-platform/aliyun/versions.js";
import type { Evidence, StableEntry } from "./fc-adopt.js";
import type { FcEvidence } from "./fc-evidence.js";
import type { EnvironmentOperations, OperationFence } from "./operations.js";

type Intent = {
  operationId: string;
  generation: string;
  phase: string;
  kind: "deploy" | "rollback" | "adopt";
  from: string | null;
  to: string;
  dispatched: boolean;
  markerDigest?: string | null;
  rejected?: boolean;
  versionOperationId: string;
  targetDeploymentId: string;
  entry: Evidence;
  evidence: FcEvidence | null;
  variables?: unknown[];
};
type Outcome = "committed" | "failed" | "unknown";
type Dependencies = {
  ops: Pick<EnvironmentOperations, "fcSwitch" | "fcReconcile">;
  requestHash: string;
  versions: Pick<FcVersions, "verifySwitchOwner">;
  entry: Pick<StableEntry, "inspect">;
  authorize(fence: OperationFence): Promise<boolean>;
  /** Revalidate immutable version, configuration and policy using trusted sources. */
  verify(intent: Intent): Promise<{ deployment?: object; functionBinding?: object }>;
};

/** Recovery owns no cloud writers. A rejection is terminal only after M2's
 * trusted not_written transaction. Never infer it from a missing resource. */
export function createFcReconciler({ ops, requestHash, entry, versions, authorize, verify }: Dependencies) {
  return {
    async reconcileFcOperation(fence: OperationFence): Promise<Outcome> {
      try {
        if (!/^[a-f0-9]{64}$/.test(requestHash) || !await authorize(fence)) return "unknown";
        const s: Intent = await ops.fcReconcile(fence, "read", requestHash);
        if (s.operationId !== fence.operationId || s.generation !== fence.generation) return "unknown";
        if (s.phase === "succeeded") return "committed";
        if (s.phase === "failed") return "failed";
        // New triggers and adoption require M2's post-attach readback. An
        // incomplete Publish or CreateFunction has no authority to switch.
        // A matching private alias marker can replace a lost SDK ACK. Its
        // digest alone is not proof: verifySwitchOwner must match it on FC.
        if (s.rejected || (s.markerDigest != null && !/^[a-f0-9]{64}$/.test(s.markerDigest))) return "unknown";
        if (s.phase !== "verified" && !(s.phase === "alias" && s.from &&
            (s.dispatched === true || s.markerDigest))) return "unknown";
        const { target, versionId, triggerId, endpoint, policyDigest, minInstances } = s.entry;
        if (!versions.verifySwitchOwner || !target.functionId || target.appId !== fence.appId ||
            target.environmentId !== fence.environmentId || !versionId || !/^[1-9]\d*$/.test(versionId) ||
            s.to !== versionId || s.from === s.to || !triggerId || !endpoint || !policyDigest ||
            !s.targetDeploymentId || !s.versionOperationId ||
            (s.kind !== "rollback" && s.versionOperationId !== fence.operationId) ||
            (s.kind === "deploy" ? s.targetDeploymentId !== fence.attemptId : fence.attemptId !== null)) return "unknown";
        const fields = await verify(s);
        const { trigger, stable } = await entry.inspect(target);
        if (trigger?.qualifier !== "stable" || trigger.triggerId !== triggerId || trigger.endpoint !== endpoint ||
            trigger.policyDigest !== policyDigest || (stable ?? 0) !== minInstances) return "unknown";
        await versions.verifySwitchOwner({ target, versionId }, fence.operationId, s.versionOperationId, s.markerDigest);
        if (!await authorize(fence)) return "unknown";
        const data = { requestHash, from: s.from, entry: s.entry };
        if (s.phase === "alias") await ops.fcSwitch(fence, "verified", data);
        const result = await ops.fcSwitch(fence, "finish", { ...fields, ...data, to: s.to });
        if (result?.operationId === fence.operationId && result.generation === fence.generation &&
            result.from === s.from && result.to === s.to && result.servingDeploymentId === s.targetDeploymentId &&
            Number.isFinite(Date.parse(result.observedAt))) return "committed";
      } catch {
        // Neither credentials nor provider errors belong in a recovery result.
      }
      return "unknown";
    },
  };
}

type RecoveryScope = Pick<OperationFence, "operationId" | "generation" | "appId" | "environmentId"> & { operatorId: string };
type OperatorService = Dependencies & {
  operatorId: string;
  authorizeOperator(scope: RecoveryScope): Promise<boolean>;
  audit(event: RecoveryScope & { outcome: "requested" | Outcome }): Promise<void>;
};

/** Internal operations entry only. Bind ops to the original actor, and supply
 * the independently authenticated operator, policy and audit sink server-side.
 * No client-facing route or operator override of the original fence. */
export async function recoverFcOperation(service: OperatorService, fence: OperationFence): Promise<Outcome> {
  const { operationId, generation, appId, environmentId } = fence;
  const scope = { operationId, generation, appId, environmentId, operatorId: service.operatorId };
  try {
    if (!scope.operatorId?.trim() || !await service.authorizeOperator(scope)) return "unknown";
    await service.audit({ ...scope, outcome: "requested" });
    const outcome = await createFcReconciler({
      ...service, authorize: async f => await service.authorizeOperator(scope) && await service.authorize(f),
    }).reconcileFcOperation(fence);
    await service.audit({ ...scope, outcome });
    return outcome;
  } catch {
    return "unknown";
  }
}
