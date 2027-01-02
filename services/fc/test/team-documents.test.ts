import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { handleBusinessApiRequest } from "../src/lib/business-api.js";
import { clearPartnerZipManifestCache } from "../src/lib/partner-knowledge-zip.js";
import {
  makeTeamDocumentsRepo,
  parseDocumentRoot,
  TEAM_DOCUMENTS_LIST_LIMIT,
} from "../src/lib/supabase-repo/team-documents.js";
import type { ProjectedPartnerPack } from "../src/lib/supabase-repo/partner-packs.js";
import { partnerKnowledgeObjectPath } from "../src/lib/validation/marketplace-paths.js";
import type { AclView } from "../src/lib/sync-acl.js";

const TEAM = "11111111-1111-1111-1111-111111111111";
const ACTOR = "33333333-3333-3333-3333-333333333333";

type Row = Record<string, any>;

/**
 * Just enough of a PostgREST builder for this module: eq / like / not-like
 * filters, order by one column, limit, maybeSingle. Filters really filter, so
 * the tests see what the query would have returned.
 */
function fakeAdmin(tables: Record<string, Row[]>, log: string[] = []) {
  return {
    from(table: string) {
      let rows = [...(tables[table] ?? [])];
      const likeToRe = (pattern: string) =>
        new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*")}$`);
      const b: any = {
        select: () => b,
        eq: (col: string, val: unknown) => {
          rows = rows.filter((r) => r[col] === val);
          return b;
        },
        like: (col: string, pattern: string) => {
          rows = rows.filter((r) => likeToRe(pattern).test(r[col]));
          return b;
        },
        not: (col: string, op: string, pattern: string) => {
          log.push(`not ${col} ${op} ${pattern}`);
          rows = rows.filter((r) => !likeToRe(pattern).test(r[col]));
          return b;
        },
        order: (col: string) => {
          rows.sort((a, z) => String(a[col]).localeCompare(String(z[col])));
          return b;
        },
        limit: (n: number) => Promise.resolve({ data: rows.slice(0, n), error: null }),
        maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
      };
      return b;
    },
  };
}

const OPEN: AclView = { denied: [], writeDenied: [], allPrefixes: [] };

function file(path: string, extra: Row = {}): Row {
  return {
    team_id: TEAM,
    path,
    deleted: false,
    size: 10,
    current_version: 1,
    updated_at: "2026-12-01T00:00:00Z",
    updated_by: ACTOR,
    content_hash: `hash:${path}`,
    ...extra,
  };
}

function repo(opts: {
  files?: Row[];
  blobs?: Row[];
  view?: AclView;
  actor?: string | null;
  audit?: any[];
  log?: string[];
}) {
  const admin = fakeAdmin({ amuxc_files: opts.files ?? [], amuxc_blobs: opts.blobs ?? [] }, opts.log);
  return makeTeamDocumentsRepo({
    serviceRoleClient: async () => admin,
    resolveCallerActorForTeam: async () => (opts.actor === null ? null : { id: opts.actor ?? ACTOR }),
    aclViewFor: async () => opts.view ?? OPEN,
    recordAccess: async (entry) => {
      opts.audit?.push(entry);
    },
    storage: () =>
      ({
        createDownloadUrl: async (key: string, ttl: number) => `https://blob.test/${key}?ttl=${ttl}`,
      }) as any,
  });
}

describe("listTeamDocuments", () => {
  test("lists one root, skips deleted rows, sorted by path", async () => {
    const r = repo({
      files: [
        file("documents/b.md"),
        file("documents/a/x.pdf"),
        file("documents/gone.md", { deleted: true }),
        file("knowledge/k.md"),
      ],
    });
    const out = await r.listTeamDocuments(TEAM, "documents");
    assert.equal(out.root, "documents");
    assert.equal(out.truncated, false);
    assert.deepEqual(
      out.items.map((i) => i.path),
      ["documents/a/x.pdf", "documents/b.md"],
    );
    assert.deepEqual(out.items[0], {
      path: "documents/a/x.pdf",
      size: 10,
      version: 1,
      updatedAt: "2026-12-01T00:00:00Z",
      updatedBy: ACTOR,
    });
  });

  test("defaults to documents and rejects any other root", async () => {
    const r = repo({ files: [file("documents/a.md"), file("knowledge/k.md")] });
    assert.equal((await r.listTeamDocuments(TEAM, null)).root, "documents");
    assert.equal((await r.listTeamDocuments(TEAM, "knowledge")).items[0].path, "knowledge/k.md");
    assert.throws(() => parseDocumentRoot("skills"), (e: any) => e.statusCode === 400);
    await assert.rejects(r.listTeamDocuments(TEAM, "../etc"), (e: any) => e.statusCode === 400);
  });

  test("a denied folder is absent from the list, not marked", async () => {
    const log: string[] = [];
    const r = repo({
      log,
      files: [file("documents/hr/pay.xlsx"), file("documents/hr-public/a.md"), file("documents/open.md")],
      view: { denied: ["documents/hr/"], writeDenied: [], allPrefixes: ["documents/hr/"] },
    });
    const out = await r.listTeamDocuments(TEAM, "documents");
    assert.deepEqual(
      out.items.map((i) => i.path),
      ["documents/hr-public/a.md", "documents/open.md"],
    );
    assert.deepEqual(log, ["not path like documents/hr/%"]);
  });

  test("a denied prefix with LIKE wildcards is still filtered, in process", async () => {
    const log: string[] = [];
    const r = repo({
      log,
      files: [file("documents/a_b/x.md"), file("documents/axb/y.md")],
      view: { denied: ["documents/a_b/"], writeDenied: [], allPrefixes: ["documents/a_b/"] },
    });
    const out = await r.listTeamDocuments(TEAM, "documents");
    assert.deepEqual(out.items.map((i) => i.path), ["documents/axb/y.md"]);
    assert.deepEqual(log, [], "a wildcard prefix must not reach SQL, where `_` would also hide axb/");
  });

  test("past the limit the list says truncated", async () => {
    const files = Array.from({ length: TEAM_DOCUMENTS_LIST_LIMIT + 1 }, (_, i) =>
      file(`documents/f${String(i).padStart(5, "0")}.md`),
    );
    const out = await repo({ files }).listTeamDocuments(TEAM, "documents");
    assert.equal(out.items.length, TEAM_DOCUMENTS_LIST_LIMIT);
    assert.equal(out.truncated, true);
  });

  test("a non-member is refused", async () => {
    await assert.rejects(repo({ actor: null }).listTeamDocuments(TEAM, "documents"), (e: any) => e.statusCode === 403);
  });
});

describe("getTeamDocumentDownload", () => {
  const blobs = [
    { team_id: TEAM, content_hash: "hash:documents/a.md", oss_key: "teams/t/a", size: 42, verified: true },
    { team_id: TEAM, content_hash: "hash:documents/pending.md", oss_key: "teams/t/p", size: 1, verified: false },
    { team_id: TEAM, content_hash: "hash:documents/hr/pay.xlsx", oss_key: "teams/t/hr", size: 9, verified: true },
  ];

  test("returns a signed URL for a live, verified file", async () => {
    const out = await repo({ files: [file("documents/a.md")], blobs }).getTeamDocumentDownload(TEAM, "documents/a.md");
    assert.equal(out.downloadUrl, "https://blob.test/teams/t/a?ttl=900");
    assert.equal(out.size, 42);
    assert.equal(out.ttlSec, 900);
  });

  test("deleted, missing and unverified files are 404", async () => {
    const r = repo({
      files: [file("documents/gone.md", { deleted: true }), file("documents/pending.md")],
      blobs,
    });
    for (const p of ["documents/gone.md", "documents/none.md", "documents/pending.md"]) {
      await assert.rejects(r.getTeamDocumentDownload(TEAM, p), (e: any) => e.statusCode === 404, p);
    }
  });

  test("bad paths are 400 before anything is read", async () => {
    const r = repo({ actor: null });
    for (const p of ["", "skills/x.md", "documents/../secret", "/documents/a.md"]) {
      await assert.rejects(r.getTeamDocumentDownload(TEAM, p), (e: any) => e.statusCode === 400, p);
    }
  });

  test("a denied path answers 404 and is audited as refused", async () => {
    const audit: any[] = [];
    const r = repo({
      audit,
      files: [file("documents/hr/pay.xlsx")],
      blobs,
      view: { denied: ["documents/hr/"], writeDenied: [], allPrefixes: ["documents/hr/"] },
    });
    await assert.rejects(r.getTeamDocumentDownload(TEAM, "documents/hr/pay.xlsx"), (e: any) => e.statusCode === 404);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].allowed, false);
    assert.equal(audit[0].action, "download");
    assert.equal(audit[0].pathPrefix, "documents/hr/");
  });

  test("an allowed read on restricted ground is audited; open ground is not", async () => {
    const audit: any[] = [];
    const r = repo({
      audit,
      files: [file("documents/hr/pay.xlsx"), file("documents/a.md")],
      blobs,
      view: { denied: [], writeDenied: [], allPrefixes: ["documents/hr/"] },
    });
    await r.getTeamDocumentDownload(TEAM, "documents/hr/pay.xlsx");
    await r.getTeamDocumentDownload(TEAM, "documents/a.md");
    assert.equal(audit.length, 1);
    assert.equal(audit[0].allowed, true);
    assert.equal(audit[0].path, "documents/hr/pay.xlsx");
  });
});

describe("team document routes are registered", () => {
  const seen: unknown[][] = [];
  const stub = new Proxy(
    {},
    {
      get: (_t, prop) =>
        typeof prop === "symbol" || prop === "then"
          ? undefined
          : async (...args: unknown[]) => {
              seen.push([prop, ...args]);
              return { items: [] };
            },
    },
  );

  for (const [path, method, args] of [
    [`/v1/teams/${TEAM}/documents?root=knowledge`, "listTeamDocuments", [TEAM, "knowledge"]],
    [`/v1/teams/${TEAM}/documents/download?path=documents%2Fa%20b.md`, "getTeamDocumentDownload", [TEAM, "documents/a b.md"]],
  ] as const) {
    test(`GET ${path}`, async () => {
      seen.length = 0;
      const [base, qs] = path.split("?");
      const res = await handleBusinessApiRequest(
        {
          httpMethod: "GET",
          path: base,
          queryStringParameters: Object.fromEntries(new URLSearchParams(qs)),
          headers: { Authorization: "Bearer test", "X-Request-Id": "req_team_docs" },
        } as any,
        { createRepository: () => stub },
      );
      assert.ok(!String(res.body ?? "").includes("Route not found"), String(res.body));
      assert.deepEqual(seen[0], [method, ...args]);
    });
  }
});

/** Build a valid uncompressed (STORED) ZIP archive in memory for tests. */
function makeStoredZip(
  entries: { name: string; content: string | Buffer; unixMode?: number }[],
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const dataBuf = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(0, 8); // STORED
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const extAttrs = ((e.unixMode ?? 0o100644) << 16) >>> 0;
    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // version made by UNIX
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(extAttrs, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, dataBuf);
    centralParts.push(central);
    offset += local.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

describe("partner knowledge read-only browse projection (Web / iOS)", () => {
  test("listTeamDocuments projects _partner/ entries into knowledge only, skipping hidden/symlinks", async () => {
    clearPartnerZipManifestCache();
    const zipBytes = makeStoredZip([
      { name: "index.md", content: "# Betly Guide\n" },
      { name: "metrics/kpi.md", content: "# KPI Definitions\n" },
      { name: ".DS_Store", content: "junk" },
      { name: "evil-link.md", content: "/etc/passwd", unixMode: 0o120777 },
    ]);
    const contentHash = createHash("sha256").update(zipBytes).digest("hex");
    const objectPath = partnerKnowledgeObjectPath("betly", contentHash);

    const pack: ProjectedPartnerPack = {
      id: "pack-1",
      teamId: TEAM,
      slug: "betly-core",
      displayName: "Betly",
      summary: "",
      skills: [],
      connectors: [],
      installed: true,
      managedByPartner: "betly",
      installPolicy: "org_required",
      revision: 4,
      uiTemplates: [],
      knowledgeMounts: [
        {
          mountKey: "guide",
          title: "Betly 官方手册",
          contentHash,
          size: zipBytes.length,
          fileCount: 2,
          mountPath: "knowledge/_partner/betly/guide",
        },
      ],
      knowledgeSeeds: [],
      createdBy: null,
      updatedBy: null,
      createdAt: "2027-01-01T00:00:00Z",
      updatedAt: "2027-01-02T00:00:00Z",
    };

    let readZipCalls = 0;
    const objects = new Map<string, Buffer>([[objectPath, zipBytes]]);
    const r = makeTeamDocumentsRepo({
      serviceRoleClient: async () =>
        fakeAdmin({
          amuxc_files: [file("documents/doc.md"), file("knowledge/team-note.md")],
          amuxc_blobs: [],
        }),
      resolveCallerActorForTeam: async () => ({ id: ACTOR }),
      aclViewFor: async () => OPEN,
      resolvePartnerPacks: async () => ({ packs: [pack] }),
      skillsStorage: () =>
        ({
          stat: async (k: string) => (objects.has(k) ? { size: objects.get(k)!.length } : null),
          readBytes: async (k: string) => {
            if (k === objectPath) readZipCalls++;
            return objects.get(k) ?? null;
          },
          writeBytes: async (k: string, b: Buffer) => {
            objects.set(k, b);
          },
          createDownloadUrl: async (k: string, ttl: number) => `https://skills.test/${k}?ttl=${ttl}`,
        }) as any,
    });

    // Does not leak into documents/
    const docsOut = await r.listTeamDocuments(TEAM, "documents");
    assert.deepEqual(
      docsOut.items.map((i) => i.path),
      ["documents/doc.md"],
    );

    // Projects into knowledge/ alongside team files, excluding hidden & symlink entries
    const kbOut = await r.listTeamDocuments(TEAM, "knowledge");
    assert.deepEqual(
      kbOut.items.map((i) => i.path),
      [
        "knowledge/_partner/betly/guide/index.md",
        "knowledge/_partner/betly/guide/metrics/kpi.md",
        "knowledge/team-note.md",
      ],
    );
    assert.equal(kbOut.items[0].version, 4);
    assert.equal(kbOut.items[0].updatedBy, null);
    assert.equal(readZipCalls, 1);

    // Second list hits manifest cache without re-reading zip
    await r.listTeamDocuments(TEAM, "knowledge");
    assert.equal(readZipCalls, 1);

    // First download extracts file from zip, caches it, and returns signed URL
    const dl1 = await r.getTeamDocumentDownload(TEAM, "knowledge/_partner/betly/guide/metrics/kpi.md");
    assert.equal(dl1.path, "knowledge/_partner/betly/guide/metrics/kpi.md");
    assert.equal(dl1.size, Buffer.byteLength("# KPI Definitions\n"));
    assert.equal(dl1.version, 4);
    assert.match(dl1.downloadUrl, /^https:\/\/skills\.test\/partner-knowledge-files\/betly\//);
    assert.equal(readZipCalls, 2);

    // Second download serves directly from immutable cache without reading zip again
    const dl2 = await r.getTeamDocumentDownload(TEAM, "knowledge/_partner/betly/guide/metrics/kpi.md");
    assert.equal(dl2.downloadUrl, dl1.downloadUrl);
    assert.equal(readZipCalls, 2);

    // Missing file, symlink, or unknown mount return 404
    for (const missing of [
      "knowledge/_partner/betly/guide/nope.md",
      "knowledge/_partner/betly/guide/evil-link.md",
      "knowledge/_partner/betly/other/index.md",
      "knowledge/_partner/other/guide/index.md",
    ]) {
      await assert.rejects(
        r.getTeamDocumentDownload(TEAM, missing),
        (e: any) => e.statusCode === 404,
        missing,
      );
    }
  });
});
