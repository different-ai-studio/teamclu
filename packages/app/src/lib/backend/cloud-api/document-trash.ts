import type { CloudApiClient } from "@/lib/backend/cloud-api/http";

export interface TeamDocumentTrashItem {
  id: string;
  kind: "file" | "folder";
  path: string;
  name: string;
  size: number;
  fileCount: number;
  deletedAt: string;
  deletedBy: string | null;
  expiresAt: string;
  fileIds: string[];
}

export interface TeamDocumentTrashList {
  items: TeamDocumentTrashItem[];
  retentionDays: number;
}

export interface TeamDocumentTrashRestoreResult {
  restored: Array<{
    id: string;
    originalPath: string;
    path: string;
    renamed: boolean;
  }>;
}

export interface DocumentTrashBackend {
  listTeamDocumentTrash(teamId: string): Promise<TeamDocumentTrashList>;
  trashTeamDocuments(teamId: string, paths: string[]): Promise<{ results: Array<{ path: string; ok: boolean; error?: string }> }>;
  restoreTeamDocumentTrash(
    teamId: string,
    input: { ids?: string[]; paths?: string[] },
  ): Promise<TeamDocumentTrashRestoreResult>;
  purgeTeamDocumentTrash(
    teamId: string,
    input: { ids?: string[]; paths?: string[]; empty?: boolean },
  ): Promise<{ purged: number }>;
}

export function createDocumentTrashModule(client: CloudApiClient): DocumentTrashBackend {
  const base = (teamId: string) => `/v1/teams/${encodeURIComponent(teamId)}/documents/trash`;
  return {
    async listTeamDocumentTrash(teamId) {
      const out = await client.get<TeamDocumentTrashList>(base(teamId));
      return { items: out.items ?? [], retentionDays: out.retentionDays ?? 30 };
    },
    async trashTeamDocuments(teamId, paths) {
      return client.post(base(teamId), { paths });
    },
    async restoreTeamDocumentTrash(teamId, input) {
      return client.post(`${base(teamId)}/restore`, input);
    },
    async purgeTeamDocumentTrash(teamId, input) {
      return client.post(`${base(teamId)}/purge`, input);
    },
  };
}
