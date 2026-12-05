import type { CloudApiClient } from "@/lib/backend/cloud-api/http";

/**
 * A top-level `documents/<folder>/` prefix — the only shape the
 * document-libraries API accepts. Mirrors `isDocumentLibraryPrefix` in
 * services/fc/src/lib/document-library-access.ts.
 */
export function isDocumentLibraryPrefix(prefix: string): boolean {
  return /^documents\/[^/]+\/$/.test(prefix) && !prefix.includes("..");
}

export interface DocumentLibraryRole {
  id: string;
  code: string;
  name: string;
  status: "active" | "inactive";
}

export type DocumentLibraryEnforcement = "visibility" | "writers";
export type DocumentLibraryEffect = "stop_sync" | "lose_write";

export interface DocumentLibrary {
  id: string;
  pathPrefix: string;
  audience: "roles" | "actors";
  roles: DocumentLibraryRole[];
  actorIds: string[];
  /** Omitted by an older server. That means `visibility`. */
  enforcement?: DocumentLibraryEnforcement;
  affectedFiles?: number;
  affectedMembers?: number;
  effect?: DocumentLibraryEffect;
}

export interface DocumentLibraryImpact {
  pathPrefix: string;
  affectedFiles: number;
  affectedMembers: number;
  /** Absent on an older server. Treat that as `stop_sync`. */
  effect?: DocumentLibraryEffect;
}

export interface DocumentLibrariesBackend {
  listDocumentLibraries(teamId: string): Promise<DocumentLibrary[]>;
  previewDocumentLibrary(
    teamId: string,
    input: { pathPrefix: string; roleIds: string[]; enforcement?: DocumentLibraryEnforcement },
  ): Promise<DocumentLibraryImpact>;
  createDocumentLibrary(
    teamId: string,
    input: {
      pathPrefix: string;
      roleIds: string[];
      enforcement?: DocumentLibraryEnforcement;
      confirmRevokeExisting?: boolean;
    },
  ): Promise<DocumentLibrary>;
  putDocumentLibrary(
    teamId: string,
    aclId: string,
    input: {
      roleIds: string[];
      enforcement?: DocumentLibraryEnforcement;
      confirmRevokeExisting?: boolean;
    },
  ): Promise<DocumentLibrary>;
  deleteDocumentLibrary(teamId: string, aclId: string): Promise<void>;
}

export function createDocumentLibrariesModule(client: CloudApiClient): DocumentLibrariesBackend {
  const basePath = (teamId: string) =>
    `/v1/teams/${encodeURIComponent(teamId)}/document-libraries`;
  const rulePath = (teamId: string, aclId: string) =>
    `${basePath(teamId)}/${encodeURIComponent(aclId)}`;

  return {
    async listDocumentLibraries(teamId) {
      const out = await client.get<{ items: DocumentLibrary[] }>(basePath(teamId));
      return out.items ?? [];
    },

    async previewDocumentLibrary(teamId, input) {
      return client.post<DocumentLibraryImpact>(`${basePath(teamId)}/preview`, input);
    },

    async createDocumentLibrary(teamId, input) {
      return client.post<DocumentLibrary>(basePath(teamId), input);
    },

    async putDocumentLibrary(teamId, aclId, input) {
      return client.put<DocumentLibrary>(rulePath(teamId, aclId), input);
    },

    async deleteDocumentLibrary(teamId, aclId) {
      await client.delete<void>(rulePath(teamId, aclId));
    },
  };
}
