import { lifecycleRpc } from "../app-lifecycle.js";
import { ApiError } from "../http-utils.js";
import type { RecycleReceipt, RecycleRequest } from "../repository-contract.js";
import { environmentPilotEnabled } from "./access.js";
import { environmentUnavailable } from "./resolve.js";

// A null return is reserved for a verified single-environment DELETE.
// Never fall through to legacy destructive cleanup on RPC failure.
export async function recycleBatch(host: {
  getCurrentUser: () => Promise<any>;
  serviceRoleClient: (purpose: string) => Promise<any>;
  forge: { appAccessChanged: (id: string, freezeBatch?: string) => Promise<void> };
}, request: RecycleRequest, legacySelector?: string | null): Promise<RecycleReceipt | null> {
  const { appId, appEnvironmentId, action, confirmation } = request;
  if (!environmentPilotEnabled(appId)) throw new ApiError(404, "not_found", "App environment unavailable");
  const identity = await host.getCurrentUser();
  const user = identity?.data?.user?.id;
  if (identity?.error || !user) throw new ApiError(401, "unauthorized", "Verified user required");
  const admin = await host.serviceRoleClient("coordinate application recycling");
  const result = await lifecycleRpc(admin, "environment_recycle", {
    p_user: user, p_app: appId, p_environment: appEnvironmentId, p_action: action,
    p_input: legacySelector ? { legacySelector } : confirmation ?? {},
  });
  if (result?.legacy === true && !appEnvironmentId && action === "delete") return null;
  const lifecycle = { delete:"recycled", restore:"active", purge:"purging" }[action];
  if (result?.lifecycle !== lifecycle || !result.operationId || !/^[a-f0-9]{64}$/.test(result.revision)
      || (action !== "restore" && (!result.deletedAt || !result.purgeAfter))) environmentUnavailable();
  if (!appEnvironmentId && action !== "purge") await host.forge.appAccessChanged(appId, action === "delete" ? result.operationId : undefined);
  return { lifecycle:result.lifecycle, operationId:result.operationId, revision:result.revision,
    deletedAt:result.deletedAt, purgeAfter:result.purgeAfter };
}
