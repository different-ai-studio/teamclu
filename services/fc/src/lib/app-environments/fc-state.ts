import { lifecycleRpc } from "../app-lifecycle.js";
import { environmentUnavailable } from "./resolve.js";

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

type FcMode = "legacy" | "adopting" | "stable";
type Client = { rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }> };

export function fcOperations(db: Client, appId: string, environmentId: string) {
  return {
    async readFcMode(id: string): Promise<FcMode> {
      if (!id || id !== environmentId || !appId) environmentUnavailable();
      const mode = await lifecycleRpc(db, "read_fc_mode", { p_app: appId, p_environment: id });
      if (mode !== "legacy" && mode !== "adopting" && mode !== "stable") environmentUnavailable();
      return mode;
    },
  };
}
