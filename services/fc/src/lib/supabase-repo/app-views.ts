import { ApiError } from "../http-utils.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AppViewSpec } from "../provisioning/app-runtime-spec.js";

export interface AppViewRow {
  id: string;
  appId: string;
  viewId: string;
  title: string;
  description: string;
  path: string;
  paramsSchema: Record<string, unknown>;
  enabled: boolean;
  updatedAt: string;
}

function mapAppViewRow(r: any): AppViewRow {
  return {
    id: String(r.id),
    appId: String(r.app_id),
    viewId: String(r.view_id),
    title: String(r.title ?? r.view_id),
    description: String(r.description ?? ""),
    path: String(r.path ?? "/"),
    paramsSchema:
      r.params_schema && typeof r.params_schema === "object" && !Array.isArray(r.params_schema)
        ? (r.params_schema as Record<string, unknown>)
        : {},
    enabled: r.enabled !== false,
    updatedAt: String(r.updated_at ?? r.created_at ?? new Date().toISOString()),
  };
}

/**
 * Sync the `views` array declared in `teamclu.app.json` into `amux.app_views`.
 *
 * - Preserves an operator's existing `enabled` toggle for views that remain declared.
 * - Inserts newly declared views as `enabled: true`.
 * - Removes rows whose `view_id` was removed from `teamclu.app.json`.
 */
export async function syncAppViews(
  client: SupabaseClient,
  appId: string,
  views: AppViewSpec[] | undefined,
): Promise<AppViewRow[]> {
  if (!Array.isArray(views)) return [];

  const { data: existingRows, error: readErr } = await client
    .schema("amux")
    .from("app_views")
    .select("view_id, enabled")
    .eq("app_id", appId);
  if (readErr) {
    throw new ApiError(500, "db_error", `read app views failed: ${readErr.message}`);
  }

  const existingEnabled = new Map<string, boolean>();
  for (const row of existingRows ?? []) {
    existingEnabled.set(String((row as any).view_id), (row as any).enabled !== false);
  }

  const declaredIds = new Set(views.map((v) => v.id));
  const staleIds = [...existingEnabled.keys()].filter((id) => !declaredIds.has(id));
  if (staleIds.length > 0) {
    const { error: delErr } = await client
      .schema("amux")
      .from("app_views")
      .delete()
      .eq("app_id", appId)
      .in("view_id", staleIds);
    if (delErr) {
      throw new ApiError(500, "db_error", `delete stale app views failed: ${delErr.message}`);
    }
  }

  if (views.length === 0) return [];

  const now = new Date().toISOString();
  const payload = views.map((v) => ({
    app_id: appId,
    view_id: v.id,
    title: v.title,
    description: v.description ?? "",
    path: v.path,
    params_schema: v.paramsSchema ?? {},
    enabled: existingEnabled.has(v.id) ? existingEnabled.get(v.id)! : true,
    updated_at: now,
  }));

  const { data: upserted, error: upsertErr } = await client
    .schema("amux")
    .from("app_views")
    .upsert(payload, { onConflict: "app_id,view_id" })
    .select("*")
    .order("view_id", { ascending: true });
  if (upsertErr) {
    throw new ApiError(500, "db_error", `upsert app views failed: ${upsertErr.message}`);
  }

  return (upserted ?? []).map(mapAppViewRow);
}

export function createAppViewsRepo(deps: {
  client: SupabaseClient;
  serviceClient: (what: string) => Promise<SupabaseClient>;
}) {
  const { client, serviceClient } = deps;

  return {
    async listAppViews(appId: string): Promise<AppViewRow[]> {
      const { data, error } = await client
        .schema("amux")
        .from("app_views")
        .select("*")
        .eq("app_id", appId)
        .order("view_id", { ascending: true });
      if (error) {
        if (/relation .* does not exist/i.test(error.message)) return [];
        throw new ApiError(500, "db_error", `list app views failed: ${error.message}`);
      }
      return (data ?? []).map(mapAppViewRow);
    },

    async getAppView(appId: string, viewId: string): Promise<AppViewRow | null> {
      const { data, error } = await client
        .schema("amux")
        .from("app_views")
        .select("*")
        .eq("app_id", appId)
        .eq("view_id", viewId)
        .maybeSingle();
      if (error) {
        if (/relation .* does not exist/i.test(error.message)) return null;
        throw new ApiError(500, "db_error", `get app view failed: ${error.message}`);
      }
      return data ? mapAppViewRow(data) : null;
    },

    async setAppViewEnabled(
      appId: string,
      viewId: string,
      enabled: boolean,
    ): Promise<AppViewRow | null> {
      const admin = await serviceClient("update app view enabled state");
      const { data, error } = await admin
        .schema("amux")
        .from("app_views")
        .update({ enabled, updated_at: new Date().toISOString() })
        .eq("app_id", appId)
        .eq("view_id", viewId)
        .select("*")
        .maybeSingle();
      if (error) {
        throw new ApiError(500, "db_error", `update app view failed: ${error.message}`);
      }
      return data ? mapAppViewRow(data) : null;
    },
  };
}
