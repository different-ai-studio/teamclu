import { authenticateRuntimeToken } from "../provisioning/app-secrets.js";
import { environmentUnavailable } from "./resolve.js";

/** Only service-role repositories may request this snapshot. Neither a
 * gateway environment nor mutable application defaults select the runtime. */
export async function runtimeEntry(db: any, appId: string, environmentId?: string, userId?: string) {
  const { data, error } = await db.rpc("runtime_entry", {
    p_app: appId, p_environment: environmentId ?? null, p_user: userId ?? null,
  });
  if (error) environmentUnavailable();
  if (!data || data.id !== appId || !data.app_environment_id || !data.initial_environment_id ||
      data.app_environment_id !== (environmentId ?? data.initial_environment_id) ||
      typeof data.multi !== "boolean" || typeof data.session_version !== "string") return null;
  return data;
}

export async function runtimeIdentity(db: any, appId: string, kind: string, token: string, target?: string) {
  const identity = await authenticateRuntimeToken(db, appId, kind, token, target);
  if (!identity) return null;
  if (!identity.environmentId) return target === undefined ? { ...identity, multi: false, quota: null } : null;
  const entry = await runtimeEntry(db, appId, target);
  if (!entry || entry.app_environment_id !== identity.environmentId) return null;
  return { ...identity, multi: entry.multi as boolean, quota: entry.storage_quota_bytes };
}
