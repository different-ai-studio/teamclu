import { describe, expect, it, vi } from "vitest";
import { createDocumentTrashModule } from "@/lib/backend/cloud-api/document-trash";
import type { CloudApiClient } from "@/lib/backend/cloud-api/http";

function mockClient(handlers: {
  get?: (path: string) => Promise<unknown>;
  post?: (path: string, body?: unknown) => Promise<unknown>;
}): CloudApiClient {
  return {
    get: vi.fn(handlers.get ?? (async () => { throw new Error("unexpected GET"); })),
    post: vi.fn(handlers.post ?? (async () => { throw new Error("unexpected POST"); })),
    patch: vi.fn(async () => { throw new Error("unexpected PATCH"); }),
    put: vi.fn(async () => { throw new Error("unexpected PUT"); }),
    delete: vi.fn(async () => { throw new Error("unexpected DELETE"); }),
    postRaw: vi.fn(async () => { throw new Error("not impl"); }),
    getRaw: vi.fn(async () => { throw new Error("not impl"); }),
  } as unknown as CloudApiClient;
}

describe("document-trash module", () => {
  it("calls the recycle-bin API paths", async () => {
    const get = vi.fn(async () => ({ items: [], retentionDays: 30 }));
    const post = vi.fn(async () => ({ results: [], restored: [], purged: 1 }));
    const api = createDocumentTrashModule(mockClient({ get, post }));
    await api.listTeamDocumentTrash("team-1");
    await api.trashTeamDocuments("team-1", ["documents/a.md"]);
    await api.restoreTeamDocumentTrash("team-1", { ids: ["t1"] });
    await api.purgeTeamDocumentTrash("team-1", { empty: true });
    expect(get).toHaveBeenCalledWith("/v1/teams/team-1/documents/trash");
    expect(post).toHaveBeenCalledWith("/v1/teams/team-1/documents/trash", { paths: ["documents/a.md"] });
    expect(post).toHaveBeenCalledWith("/v1/teams/team-1/documents/trash/restore", { ids: ["t1"] });
    expect(post).toHaveBeenCalledWith("/v1/teams/team-1/documents/trash/purge", { empty: true });
  });
});
