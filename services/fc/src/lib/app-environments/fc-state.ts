import { lifecycleRpc } from "../app-lifecycle.js";
import { isBindingRevision } from "./access.js";
import { environmentUnavailable } from "./resolve.js";
import type { OperationFence } from "./operations.js";

/** Server-resolved identity. A function name alone can survive a recreation. */
export type FcTarget = {
  accountId: string;
  region: string;
  appId: string;
  environmentId: string;
  functionName: string;
  functionId: string;
};

export type VersionRef = { target: FcTarget; versionId: string };
export type SwitchIntent = { operationId: string; from: string | null; to: string };

type FcKind = "adopt" | "rollback" | "gc";
type FcMode = "legacy" | "adopting" | "stable";
export type FcAdmission = { enabledKinds: readonly FcKind[] };
type Client = { rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }> };

/** The caller resolves the app allowlist and per-action switches. Removing
 * admission must never suppress a mode read or change the persisted mode. */
export function fcOperations(db: Client, user: string, appId: string, environmentId: string,
  admission: FcAdmission = { enabledKinds: [] }) {
  return {
    async readFcMode(id: string): Promise<FcMode> {
      if (!id || id !== environmentId || !appId) environmentUnavailable();
      const mode = await lifecycleRpc(db, "read_fc_mode", { p_app: appId, p_environment: id });
      if (mode !== "legacy" && mode !== "adopting" && mode !== "stable") environmentUnavailable();
      return mode;
    },
    async beginFcOperation(target: FcTarget, kind: FcKind, requestKey: string, expectedGeneration: string,
      bindingRevision?: string): Promise<OperationFence> {
      if (!admission.enabledKinds.includes(kind) || !user || !appId || !environmentId ||
          target?.appId !== appId || target.environmentId !== environmentId ||
          !target.functionName || !target.functionId || !target.region || !target.accountId ||
          !requestKey?.trim() || !isBindingRevision(expectedGeneration)) environmentUnavailable();
      if (kind === "adopt" && !isBindingRevision(bindingRevision)) environmentUnavailable();
      const fence = await lifecycleRpc(db, kind === "adopt" ? "begin_fc_adoption" : "begin_fc_operation", {
        p_user: user, p_app: appId, p_environment: environmentId, p_target: target,
        ...(kind === "adopt" ? { p_binding_revision: bindingRevision } : { p_kind: kind }),
        p_key: requestKey, p_generation: expectedGeneration,
      });
      if (!fence?.operationId || fence.appId !== appId || fence.environmentId !== environmentId ||
          fence.attemptId !== null || fence.token !== null || !isBindingRevision(fence.generation) ||
          BigInt(fence.generation) !== BigInt(expectedGeneration) + 1n) environmentUnavailable();
      return fence;
    },
  };
}

export function fcEnabled(scope: Pick<FcTarget, "appId" | "environmentId">, kind: "adopt" | "deploy" | "rollback" | "uninstall", env = process.env) {
  return env["APPS_FC_" + kind.toUpperCase() + "_ENABLED"] === "true" &&
    !!scope.appId && !!scope.environmentId &&
    !!env.APPS_FC_ENVIRONMENTS?.split(",").some(pair => pair.trim() === scope.appId + "/" + scope.environmentId);
}
