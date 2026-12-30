import { ApiError } from "../http-utils.js";
import type { SupabaseClient } from "@supabase/supabase-js";

export interface UiTemplateRow {
  id: string;
  teamId: string;
  slug: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  specTemplate: Record<string, unknown>;
  boundSkillOrApi: string | null;
  version: number;
  visibility: "team" | "org";
  updatedAt: string;
}

export interface UpsertUiTemplateInput {
  slug: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  specTemplate: Record<string, unknown>;
  boundSkillOrApi: string | null;
  visibility: "team" | "org";
}

function mapRow(r: any): UiTemplateRow {
  return {
    id: r.id,
    teamId: r.team_id,
    slug: r.slug,
    name: r.name,
    description: r.description ?? "",
    inputSchema: r.input_schema ?? {},
    specTemplate: r.spec_template ?? {},
    boundSkillOrApi: r.bound_skill_or_api ?? null,
    version: Number(r.version ?? 1),
    visibility: r.visibility === "org" ? "org" : "team",
    updatedAt: r.updated_at ?? r.created_at ?? new Date().toISOString(),
  };
}

export function createUiTemplatesRepo(deps: {
  client: SupabaseClient;
  getUserId: () => Promise<string | null>;
}) {
  const { client, getUserId } = deps;

  return {
    async listUiTemplates(teamId: string): Promise<UiTemplateRow[]> {
      const { data, error } = await client
        .schema("amux")
        .from("ui_templates")
        .select("*")
        .eq("team_id", teamId)
        .order("updated_at", { ascending: false });
      if (error) throw new ApiError(500, "db_error", `list ui templates failed: ${error.message}`);
      return (data ?? []).map(mapRow);
    },

    async upsertUiTemplate(teamId: string, input: UpsertUiTemplateInput): Promise<UiTemplateRow> {
      const userId = await getUserId();
      const { data: existing } = await client
        .schema("amux")
        .from("ui_templates")
        .select("id, version")
        .eq("team_id", teamId)
        .eq("slug", input.slug)
        .maybeSingle();

      const nextVersion = existing ? Number(existing.version ?? 1) + 1 : 1;
      const now = new Date().toISOString();

      const payload = {
        team_id: teamId,
        slug: input.slug,
        name: input.name,
        description: input.description,
        input_schema: input.inputSchema,
        spec_template: input.specTemplate,
        bound_skill_or_api: input.boundSkillOrApi,
        version: nextVersion,
        visibility: input.visibility,
        ...(existing ? {} : { created_by_user_id: userId }),
        updated_at: now,
      };

      const { data, error } = await client
        .schema("amux")
        .from("ui_templates")
        .upsert(payload, { onConflict: "team_id,slug" })
        .select("*")
        .single();
      if (error) throw new ApiError(500, "db_error", `upsert ui template failed: ${error.message}`);
      return mapRow(data);
    },

    async deleteUiTemplate(teamId: string, slug: string): Promise<void> {
      const { error } = await client
        .schema("amux")
        .from("ui_templates")
        .delete()
        .eq("team_id", teamId)
        .eq("slug", slug);
      if (error) throw new ApiError(500, "db_error", `delete ui template failed: ${error.message}`);
    },
  };
}
