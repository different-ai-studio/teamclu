import { createHmac, timingSafeEqual } from "node:crypto";
import { ApiError } from "../http-utils.js";
import { appLevelAtLeast, isAppPermissionLevel, type AppPermissionLevel } from "../app-permission.js";
import { verifiedResources, type ResourceTarget } from "./resources.js";
import { environmentUnavailable, type Target } from "./resolve.js";

/** Only after caller RLS. Re-check the effective level and project provider
 * bindings from the very same SQL snapshot. */
export async function requireServiceScope(
  caller: { db: any; userId: string }, target: Target, level: AppPermissionLevel,
  app: Record<string, any>, patch: Record<string, unknown> | null = null,
) {
  const { data, error } = await caller.db.rpc("environment_service", {
    p_user: caller.userId, p_app: target.appId, p_environment: target.environmentId, p_level: level, p_patch: patch,
  });
  if (error?.code === "PT403") throw new ApiError(403, "forbidden", "Insufficient environment permission");
  if (error?.code === "PT404") throw new ApiError(404, "not_found", "Environment not found");
  if (error?.code === "PT409") throw new ApiError(409, "app_environment_conflict", "Authentication settings changed. Refresh before editing.");
  if (error?.code === "22023") throw new ApiError(400, "validation_failed", "Path authentication needs a required rule");
  if (error?.code === "55000") throw new ApiError(409, "lifecycle_conflict", "Environment is busy");
  if (error || !isAppPermissionLevel(data?.level) || !appLevelAtLeast(data.level, level) ||
      !data.projection?.environment_code || !data.resources) environmentUnavailable();
  Object.assign(app, data.projection);
  const resources = verifiedResources(target, null, data.resources, process.env, app);
  if (typeof resources.initial !== "boolean" || resources.environmentCode !== app.environment_code ||
      (!resources.initial && resources.functionNamingMode !== "environment_code")) environmentUnavailable();
  if (!resources.initial) app.origin_environment_id = resources.environmentId;
  return { resources, level: data.level as AppPermissionLevel, authRevision: data.authRevision as unknown };
}

/** A storage continuation token and a SQL keyset are valid only within the
 * listing that produced them. Keep legacy cursors byte-for-byte unchanged. */
export function serviceCursor(resources: ResourceTarget | undefined, listing: string) {
  function tag(value: string) {
    const key = process.env.APP_SECRETS_ENCRYPTION_KEY;
    if (!key || !resources) environmentUnavailable();
    return createHmac("sha256", key).update(JSON.stringify([
      "service-cursor-v1", resources.appId, resources.environmentId, listing, value,
    ])).digest("base64url");
  }
  return {
    encode(value?: string | null) {
      return value && resources ? tag(value) + "." + value : value ?? null;
    },
    decode(value?: string | null) {
      if (!value || !resources) return value ?? null;
      const token = value.slice(44);
      if (!token || value[43] !== "." || !/^[\w-]{43}$/.test(value.slice(0,43)) ||
          !timingSafeEqual(Buffer.from(tag(token)), Buffer.from(value.slice(0,43)))) {
        throw new ApiError(400, "validation_failed", "Cursor does not match this listing");
      }
      return token;
    },
  };
}

export async function manageEnvironmentCron(db: any, manager: { id?: string; callerUserId: string },
  appId: string, jobId: string | null, action: "create" | "update" | "delete", fields: object | null) {
  if (!manager.id) environmentUnavailable();
  const { data, error } = await db.rpc("manage_environment_cron", {
    p_user: manager.callerUserId, p_app: appId, p_environment: manager.id,
    p_job: jobId, p_action: action, p_fields: fields,
  });
  if (error?.code === "PT403") throw new ApiError(403, "forbidden", "Environment admin required");
  if (error?.code === "PT404") throw new ApiError(404, "not_found", "Environment not found");
  if (error?.code === "22023") throw new ApiError(400, "validation_failed", "At most 20 jobs per environment");
  if (["PT409","55P03","55000"].includes(error?.code)) {
    throw new ApiError(409, "lifecycle_conflict", "Job or environment changed");
  }
  if (error || (!data && action !== "delete") || (data && (data.environment_id !== manager.id ||
      data.app_id !== appId.toLowerCase() || (jobId && data.id !== jobId.toLowerCase())))) environmentUnavailable();
  return data;
}
