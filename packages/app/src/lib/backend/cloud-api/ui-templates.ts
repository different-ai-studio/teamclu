import type { CloudApiClient } from "@/lib/backend/cloud-api/http";
import type { UiTemplatesBackend } from "@/lib/backend/types";
import type { SaveUiTemplateInput, UiTemplateRecord } from "@/stores/ui-templates-store";

export function createUiTemplatesModule(client: CloudApiClient): UiTemplatesBackend {
  return {
    async list(teamId: string): Promise<UiTemplateRecord[]> {
      const out = await client.get<{ items: UiTemplateRecord[] }>(
        `/v1/teams/${encodeURIComponent(teamId)}/ui-templates`,
      );
      return out.items ?? [];
    },
    async upsert(input: SaveUiTemplateInput): Promise<UiTemplateRecord> {
      return client.put<UiTemplateRecord>(
        `/v1/teams/${encodeURIComponent(input.teamId)}/ui-templates`,
        {
          slug: input.slug,
          name: input.name,
          description: input.description,
          inputSchema: input.inputSchema ?? {},
          specTemplate: input.specTemplate,
          boundSkillOrApi: input.boundSkillOrApi ?? null,
          visibility: input.visibility ?? "team",
        },
      );
    },
    async remove(teamId: string, slug: string): Promise<void> {
      await client.delete<void>(
        `/v1/teams/${encodeURIComponent(teamId)}/ui-templates/${encodeURIComponent(slug)}`,
      );
    },
  };
}
