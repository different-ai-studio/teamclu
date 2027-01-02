import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { handleBusinessApiRequest } from "../src/lib/business-api.js";
import {
  disambiguatedFileName,
  fullyTrashedFolder,
  groupTrashItems,
  restoreDestination,
} from "../src/lib/document-trash.js";
import { makeDocumentTrashRepo } from "../src/lib/supabase-repo/document-trash.js";
import type { AclView } from "../src/lib/sync-acl.js";

const TEAM = "11111111-1111-1111-1111-111111111111";
const ACTOR = "33333333-3333-3333-3333-333333333333";
const OPEN: AclView = { denied: [], writeDenied: [], allPrefixes: [] };

type Row = Record<string, any>;

function fakeAdmin(state: {
  trash: Row[];
  files: Row[];
  inSizes?: number[];
  rpc?: (name: string, args: any) => Promise<{ data: any; error: any }>;
}) {
  const matches = (row: Row, filters: Array<(row: Row) => boolean>) => filters.every((fn) => fn(row));
  return {
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = [];
      let pendingUpdate: Row | null = null;
      const rows = () => (table === "amuxc_document_trash" ? state.trash : state.files);
      const b: any = {
        select: () => b,
        update: (patch: Row) => {
          pendingUpdate = patch;
          return b;
        },
        eq: (col: string, val: unknown) => {
          filters.push((row) => row[col] === val);
          return b;
        },
        is: (col: string, val: unknown) => {
          filters.push((row) => row[col] == val);
          return b;
        },
        gt: (col: string, val: unknown) => {
          filters.push((row) => String(row[col]) > String(val));
          return b;
        },
        like: (col: string, pattern: string) => {
          const re = new RegExp(`^${pattern.replace(/%/g, ".*")}$`);
          filters.push((row) => re.test(String(row[col])));
          return b;
        },
        in: (col: string, vals: unknown[]) => {
          state.inSizes?.push(vals.length);
          filters.push((row) => vals.includes(row[col]));
          return b;
        },
        order: () => b,
        limit: async () => ({ data: rows().filter((row) => matches(row, filters)), error: null }),
        maybeSingle: async () => ({
          data: rows().find((row) => matches(row, filters)) ?? null,
          error: null,
        }),
        then: (resolve: any, reject: any) => {
          try {
            if (pendingUpdate) {
              for (const row of rows()) {
                if (matches(row, filters)) Object.assign(row, pendingUpdate);
              }
            }
            return Promise.resolve({ data: rows().filter((row) => matches(row, filters)), error: null }).then(
              resolve,
              reject,
            );
          } catch (error) {
            return Promise.reject(error).then(resolve, reject);
          }
        },
      };
      return b;
    },
    schema() {
      return {
        rpc: (name: string, args: any) =>
          state.rpc
            ? state.rpc(name, args)
            : Promise.resolve({ data: name.includes("purge") ? 0 : [{ change_seq: 9, version: 2 }], error: null }),
      };
    },
  };
}

function trashRow(path: string, extra: Row = {}): Row {
  return {
    id: extra.id ?? `id:${path}`,
    team_id: TEAM,
    original_path: path,
    size: extra.size ?? 10,
    deleted_at: extra.deleted_at ?? "2026-12-20T00:00:00Z",
    deleted_by: ACTOR,
    expires_at: extra.expires_at ?? "2027-01-20T00:00:00Z",
    restored_at: null,
    purged_at: null,
    content_hash: `hash:${path}`,
    ...extra,
  };
}

function repo(opts: {
  trash?: Row[];
  files?: Row[];
  view?: AclView;
  actor?: string | null;
  rpc?: (name: string, args: any) => Promise<{ data: any; error: any }>;
}) {
  const state = { trash: opts.trash ?? [], files: opts.files ?? [], inSizes: [] as number[], rpc: opts.rpc };
  return {
    state,
    api: makeDocumentTrashRepo({
      serviceRoleClient: async () => fakeAdmin(state),
      resolveCallerActorForTeam: async () => (opts.actor === null ? null : { id: opts.actor ?? ACTOR }),
      aclViewFor: async () => opts.view ?? OPEN,
      now: () => new Date("2026-12-22T00:00:00Z"),
    }),
  };
}

describe("document trash grouping", () => {
  test("a fully deleted folder is listed as one folder", () => {
    const items = groupTrashItems(
      [
        { id: "1", originalPath: "documents/hr/a.pdf", size: 4, deletedAt: "2026-12-20T00:00:00Z", deletedBy: ACTOR, expiresAt: "2027-01-20T00:00:00Z" },
        { id: "2", originalPath: "documents/hr/b.pdf", size: 6, deletedAt: "2026-12-21T00:00:00Z", deletedBy: ACTOR, expiresAt: "2027-01-20T00:00:00Z" },
      ],
      ["documents/finance/c.pdf"],
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, "folder");
    assert.equal(items[0].path, "documents/hr/");
    assert.equal(items[0].fileCount, 2);
    assert.equal(items[0].size, 10);
  });

  test("a single deleted file stays a file when siblings are still live", () => {
    const folder = fullyTrashedFolder(
      "documents/hr/a.pdf",
      [{ id: "1", originalPath: "documents/hr/a.pdf", size: 4, deletedAt: "2026-12-20T00:00:00Z", deletedBy: ACTOR, expiresAt: "2027-01-20T00:00:00Z" }],
      ["documents/hr/b.pdf"],
    );
    assert.equal(folder, null);
  });

  test("restore auto-renames when the original path is live", () => {
    const dest = restoreDestination("documents/hr/a.pdf", new Set(["documents/hr/a.pdf"]));
    assert.equal(dest.renamed, true);
    assert.equal(dest.path, "documents/hr/a copy.pdf");
    assert.equal(disambiguatedFileName("a.pdf", (name) => name === "a.pdf" || name === "a copy.pdf"), "a copy 2.pdf");
  });
});

describe("document trash repository", () => {
  test("lists only items the caller can see", async () => {
    const { api } = repo({
      trash: [trashRow("documents/hr/a.pdf"), trashRow("documents/finance/b.pdf")],
      files: [{ team_id: TEAM, path: "documents/hr/keep.pdf", deleted: false }],
      view: { denied: ["documents/finance/"], writeDenied: [], allPrefixes: ["documents/finance/"] },
    });
    const out = await api.listTeamDocumentTrash(TEAM);
    assert.deepEqual(out.items.map((item) => item.path), ["documents/hr/a.pdf"]);
  });

  test("restore writes the original path when it is free", async () => {
    const calls: any[] = [];
    const { api } = repo({
      trash: [trashRow("documents/hr/a.pdf", { id: "t1" })],
      files: [],
      rpc: async (name, args) => {
        calls.push([name, args]);
        return { data: [{ path: args.p_dest_path, version: 3, change_seq: 11 }], error: null };
      },
    });
    const out = await api.restoreTeamDocumentTrash(TEAM, { ids: ["t1"] });
    assert.equal(out.restored[0].path, "documents/hr/a.pdf");
    assert.equal(out.restored[0].renamed, false);
    assert.ok(calls.some(([name]) => name === "amuxc_restore_document_trash"));
  });

  test("restore refuses a path the caller cannot write", async () => {
    const { api } = repo({
      trash: [trashRow("documents/finance/b.pdf", { id: "t2" })],
      view: { denied: [], writeDenied: ["documents/finance/"], allPrefixes: ["documents/finance/"] },
    });
    await assert.rejects(api.restoreTeamDocumentTrash(TEAM, { ids: ["t2"] }), (e: any) => e.statusCode === 404);
  });

  test("purge marks selected items and empty skips write-denied paths", async () => {
    const { api, state } = repo({
      trash: [trashRow("documents/hr/a.pdf", { id: "t1" }), trashRow("documents/finance/b.pdf", { id: "t2" })],
      view: { denied: [], writeDenied: ["documents/finance/"], allPrefixes: ["documents/finance/"] },
    });
    const one = await api.purgeTeamDocumentTrash(TEAM, { ids: ["t1"] });
    assert.equal(one.purged, 1);
    assert.ok(state.trash.find((row) => row.id === "t1")?.purged_at);
    const emptied = await api.purgeTeamDocumentTrash(TEAM, { empty: true });
    assert.equal(emptied.purged, 0);
    assert.equal(state.trash.find((row) => row.id === "t2")?.purged_at, null);
  });

  test("emptying a large bin splits the id filter", async () => {
    const trash = Array.from({ length: 250 }, (_, n) => trashRow(`documents/hr/${n}.pdf`));
    const { api, state } = repo({ trash });
    assert.equal((await api.purgeTeamDocumentTrash(TEAM, { empty: true })).purged, 250);
    assert.ok(trash.every((row) => row.purged_at));
    assert.deepEqual(state.inSizes, [100, 100, 50]);
  });

  test("trashing a live known-only path calls complete_delete", async () => {
    const calls: string[] = [];
    const { api } = repo({
      files: [{ team_id: TEAM, path: "documents/hr/a.pdf", current_version: 2, deleted: false }],
      rpc: async (name) => {
        calls.push(name);
        return { data: [{ version: 3, change_seq: 4 }], error: null };
      },
    });
    const out = await api.trashTeamDocuments(TEAM, { paths: ["documents/hr/a.pdf"] });
    assert.equal(out.results[0].ok, true);
    assert.deepEqual(calls, ["amuxc_complete_delete"]);
  });

  test("non-members cannot list the bin", async () => {
    const { api } = repo({ actor: null });
    await assert.rejects(api.listTeamDocumentTrash(TEAM), (e: any) => e.statusCode === 403);
  });
});

describe("document trash routes are registered", () => {
  const seen: unknown[][] = [];
  const stub = new Proxy(
    {},
    {
      get: (_t, prop) =>
        typeof prop === "symbol" || prop === "then"
          ? undefined
          : async (...args: unknown[]) => {
              seen.push([prop, ...args]);
              return { items: [], results: [], restored: [], purged: 0 };
            },
    },
  );

  test("GET /documents/trash", async () => {
    seen.length = 0;
    const res = await handleBusinessApiRequest(
      {
        httpMethod: "GET",
        path: `/v1/teams/${TEAM}/documents/trash`,
        headers: { Authorization: "Bearer test", "X-Request-Id": "req_trash" },
      } as any,
      { createRepository: () => stub },
    );
    assert.ok(!String(res.body ?? "").includes("Route not found"), String(res.body));
    assert.deepEqual(seen[0], ["listTeamDocumentTrash", TEAM]);
  });
});
