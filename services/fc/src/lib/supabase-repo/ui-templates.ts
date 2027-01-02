import { ApiError } from "../http-utils.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveTeamPartnerPacks } from "./partner-packs.js";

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
  managedByPartner?: string | null;
  packSlug?: string | null;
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
  serviceRoleClient?: (what: string) => Promise<any>;
  resolveCallerActorForTeam?: (teamId: string) => Promise<{ id: string } | null>;
}) {
  const { client, getUserId, serviceRoleClient, resolveCallerActorForTeam } = deps;

  return {
    async listUiTemplates(teamId: string): Promise<UiTemplateRow[]> {
      const { data, error } = await client
        .schema("amux")
        .from("ui_templates")
        .select("*")
        .eq("team_id", teamId)
        .order("updated_at", { ascending: false });
      if (error) throw new ApiError(500, "db_error", `list ui templates failed: ${error.message}`);
      const localRows = (data ?? []).map(mapRow);

      // Project read-only partner-managed UI templates onto every team of
      // partner-bound orgs (§4.8 / #2933). Local team-owned templates with the
      // same slug take precedence so team customizations are preserved.
      if (!serviceRoleClient) return localRows;
      if (resolveCallerActorForTeam) {
        const caller = await resolveCallerActorForTeam(teamId);
        if (!caller?.id) return localRows;
      }
      const admin = await serviceRoleClient("project partner ui templates");
      const { uiTemplatesBySlug } = await resolveTeamPartnerPacks(admin, teamId);
      if (uiTemplatesBySlug.size === 0) return localRows;

      const localSlugs = new Set(localRows.map((r) => r.slug));
      const projected: UiTemplateRow[] = [];
      for (const tpl of uiTemplatesBySlug.values()) {
        if (localSlugs.has(tpl.slug)) continue;
        projected.push({
          id: tpl.id,
          teamId,
          slug: tpl.slug,
          name: tpl.name,
          description: tpl.description,
          inputSchema: tpl.inputSchema,
          specTemplate: tpl.specTemplate,
          boundSkillOrApi: tpl.boundSkillOrApi,
          version: tpl.version,
          visibility: tpl.visibility,
          managedByPartner: tpl.managedByPartner,
          packSlug: tpl.packSlug,
          updatedAt: tpl.updatedAt,
        });
      }
      projected.sort((a, b) => a.slug.localeCompare(b.slug));
      return [...localRows, ...projected];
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
      const { data: localRow, error: selErr } = await client
        .schema("amux")
        .from("ui_templates")
        .select("id")
        .eq("team_id", teamId)
        .eq("slug", slug)
        .maybeSingle();
      if (selErr) throw new ApiError(500, "db_error", `lookup ui template failed: ${selErr.message}`);

      if (!localRow && serviceRoleClient) {
        const admin = await serviceRoleClient("check partner ui template before delete");
        const { uiTemplatesBySlug } = await resolveTeamPartnerPacks(admin, teamId);
        if (uiTemplatesBySlug.has(slug)) {
          throw new ApiError(
            403,
            "forbidden",
            `partner-managed UI template is read-only and cannot be deleted: ${slug}`,
          );
        }
        return;
      }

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
