import { isAppPermissionLevel, type EnvironmentRole } from "../app-permission.js";
import { ApiError } from "../http-utils.js";
import type { EnvironmentAccessRepository } from "../repository-contract.js";
import { environmentUnavailable } from "./resolve.js";

export function environmentPilotEnabled(appId: string): boolean {
  return !!appId && (process.env.TEAMCLU_APP_ENVIRONMENT_PILOT_IDS ?? "")
    .split(",").some(id => id.trim().toLowerCase() === appId);
}

export function isBindingRevision(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

export function isEnvironmentRole(value: unknown): value is EnvironmentRole {
  return value === "none" || isAppPermissionLevel(value);
}

// Read only. An authorizing write must recheck inside its own SQL transaction.
export async function effectiveEnvironmentRole(
  actor: { actorId: string; service: any }, appId: string, appEnvironmentId: string,
): Promise<EnvironmentRole> {
  const { data, error } = await actor.service.rpc("effective_environment_role", {
    p_actor_id: actor.actorId, p_app_id: appId, p_app_environment_id: appEnvironmentId,
  });
  if (error || !isEnvironmentRole(data)) environmentUnavailable();
  return data;
}

export function makeEnvironmentAccessRepo({ getCurrentUser, serviceRoleClient }: {
  getCurrentUser: () => Promise<any>;
  serviceRoleClient: (purpose: string) => Promise<any>;
}): EnvironmentAccessRepository {
  async function permissions(appId: string, operation: string, params: object = {}) {
    const identity = await getCurrentUser();
    const userId = identity?.data?.user?.id;
    if (identity?.error || !userId) throw new ApiError(401, "unauthorized", "Verified user required");
    if (!environmentPilotEnabled(appId)) throw new ApiError(404, "not_found", "App environment not found");
    const service = await serviceRoleClient("manage environment permissions");
    const { data, error } = await service.rpc(operation, {
      p_caller_user_id: userId, p_app_id: appId, ...params,
    });
    if (error?.code === "PT403") throw new ApiError(403, "forbidden", "Direct application admin required");
    if (error?.code === "PT404") throw new ApiError(404, "not_found", "App environment or member not found");
    if (error?.code === "PT409" || error?.code === "55P03") {
      throw new ApiError(409, "app_environment_conflict", "Refresh environment permissions and retry");
    }
    if (error) environmentUnavailable();
    return data;
  }

  return {
    async listAppEnvironmentPermissions(appId) {
      const rows = await permissions(appId, "list_app_environment_permissions");
      if (!Array.isArray(rows)) environmentUnavailable();
      return rows.map(row => {
        if (!row || typeof row.appEnvironmentId !== "string" || typeof row.name !== "string"
            || typeof row.memberId !== "string" || !isBindingRevision(row.bindingRevision)
            || (row.level !== "inherit" && !isEnvironmentRole(row.level))
            || !isEnvironmentRole(row.effectiveRole) || typeof row.editable !== "boolean") environmentUnavailable();
        const { appEnvironmentId, name, memberId, level, effectiveRole, bindingRevision, editable } = row;
        return { appEnvironmentId, name, memberId, level, effectiveRole, bindingRevision, editable };
      });
    },
    async setAppEnvironmentPermission({ appId, appEnvironmentId, memberId, level, expectedRevision }) {
      const data = await permissions(appId, "set_app_environment_permission", {
        p_app_environment_id: appEnvironmentId, p_member_id: memberId, p_level: level, p_expected_revision: expectedRevision,
      });
      if (!isBindingRevision(data?.bindingRevision)) environmentUnavailable();
      return { bindingRevision: data.bindingRevision };
    },
  };
}
