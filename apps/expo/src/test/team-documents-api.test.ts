import { describe, expect, it, vi } from "vitest";

import { CloudApiError } from "../lib/cloud-api/client";
import {
  buildDocumentTree,
  cacheSafeFileName,
  createTeamDocumentsApi,
  documentEntries,
  documentFileKind,
  findDocumentFolder,
  fileNameFromPath,
  formatFileSize,
  isInAppReadable,
  isLegacyEncryptedBlob,
  mimeTypeForFile,
  type TeamDocumentFile,
} from "../features/documents/team-documents-api";

function api(fetchImpl: ReturnType<typeof vi.fn>) {
  return createTeamDocumentsApi({
    baseUrl: "https://cloud.test",
    getAccessToken: async () => "tok",
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function file(path: string, over: Partial<TeamDocumentFile> = {}): TeamDocumentFile {
  return { path, size: 10, version: 1, updatedAt: null, updatedBy: null, ...over };
}

describe("createTeamDocumentsApi", () => {
  it("lists one root and fills defaults", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      json({
        root: "knowledge",
        truncated: true,
        items: [
          { path: "knowledge/a.md", size: 3, version: 2, updatedAt: "2026-12-01T00:00:00Z", updatedBy: "act-1" },
          { path: "knowledge/b.md" },
        ],
      }),
    );

    const listing = await api(fetchImpl).listDocuments("t1", "knowledge");

    expect(fetchImpl.mock.calls[0][0]).toBe("https://cloud.test/v1/teams/t1/documents?root=knowledge");
    expect(listing.root).toBe("knowledge");
    expect(listing.truncated).toBe(true);
    expect(listing.items).toEqual([
      { path: "knowledge/a.md", size: 3, version: 2, updatedAt: "2026-12-01T00:00:00Z", updatedBy: "act-1" },
      { path: "knowledge/b.md", size: 0, version: 0, updatedAt: null, updatedBy: null },
    ]);
  });

  it("treats a missing truncated flag as false and skips the call without a team", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({ items: [] }));
    const listing = await api(fetchImpl).listDocuments("t1", "documents");
    expect(listing).toEqual({ root: "documents", truncated: false, items: [] });

    const none = await api(fetchImpl).listDocuments("", "documents");
    expect(none.items).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("asks for a download URL with the full path encoded", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      json({
        path: "documents/财务/报表 1.xlsx",
        size: 42,
        version: 7,
        downloadUrl: "https://oss.test/signed",
        ttlSec: 900,
      }),
    );

    const download = await api(fetchImpl).getDownload("t1", "documents/财务/报表 1.xlsx");

    expect(fetchImpl.mock.calls[0][0]).toBe(
      `https://cloud.test/v1/teams/t1/documents/download?path=${encodeURIComponent("documents/财务/报表 1.xlsx")}`,
    );
    expect(download).toEqual({
      path: "documents/财务/报表 1.xlsx",
      size: 42,
      version: 7,
      updatedAt: null,
      downloadUrl: "https://oss.test/signed",
      ttlSec: 900,
    });
  });

  it("surfaces 404 as a CloudApiError the screen can branch on", async () => {
    const fetchImpl = vi
      .fn()
      .mockImplementation(async () =>
        json({ error: { code: "not_found", message: "Not found" } }, 404),
      );
    const failure = await api(fetchImpl)
      .getDownload("t1", "documents/x")
      .catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(CloudApiError);
    expect(failure).toMatchObject({ status: 404 });
  });
});

describe("buildDocumentTree", () => {
  const items = [
    file("documents/财务/报表.xlsx", { updatedAt: "2026-12-01T00:00:00Z" }),
    file("documents/财务/2026/q4.pdf", { updatedAt: "2026-12-10T00:00:00Z" }),
    file("documents/readme.md"),
    file("documents/Alpha/b.txt"),
    file("documents/item 10.md"),
    file("documents/item 2.md"),
    // Not under this root — ignored.
    file("knowledge/other.md"),
  ];

  it("nests files under their folders and rolls counts and times up", () => {
    const tree = buildDocumentTree(items, "documents");
    expect(tree.fileCount).toBe(6);
    expect(tree.updatedAt).toBe("2026-12-10T00:00:00Z");

    const finance = findDocumentFolder(tree, "财务");
    expect(finance?.path).toBe("财务");
    expect(finance?.fileCount).toBe(2);
    expect(finance?.updatedAt).toBe("2026-12-10T00:00:00Z");
    expect(finance?.files.map((f) => f.path)).toEqual(["documents/财务/报表.xlsx"]);

    const q4 = findDocumentFolder(tree, "财务/2026");
    expect(q4?.files[0]).toMatchObject({ name: "q4.pdf", path: "documents/财务/2026/q4.pdf" });
  });

  it("lists folders before files, each sorted number-aware", () => {
    const tree = buildDocumentTree(items, "documents");
    const entries = documentEntries(tree);
    expect(entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
      "folder:Alpha",
      "folder:财务",
      "file:item 2.md",
      "file:item 10.md",
      "file:readme.md",
    ]);
  });

  it("answers null for a folder that is gone and the root for an empty path", () => {
    const tree = buildDocumentTree(items, "documents");
    expect(findDocumentFolder(tree, "missing")).toBeNull();
    expect(findDocumentFolder(tree, "")).toBe(tree);
  });

  it("builds an empty root from no rows", () => {
    const tree = buildDocumentTree([], "knowledge");
    expect(documentEntries(tree)).toEqual([]);
    expect(tree.fileCount).toBe(0);
  });
});

describe("file helpers", () => {
  it("detects the legacy AMXC envelope by its magic and version byte", () => {
    const magic = [0x41, 0x4d, 0x58, 0x43];
    expect(isLegacyEncryptedBlob([...magic, 0x01, 0xff])).toBe(true);
    expect(isLegacyEncryptedBlob(new Uint8Array([...magic, 0x02]))).toBe(true);
    expect(isLegacyEncryptedBlob([...magic, 0x03])).toBe(false);
    expect(isLegacyEncryptedBlob(magic)).toBe(false);
    expect(isLegacyEncryptedBlob([0x23, 0x20, 0x41, 0x4d, 0x58])).toBe(false);
  });

  it("classifies files by extension", () => {
    expect(documentFileKind("a.MD")).toBe("markdown");
    expect(documentFileKind("报表.xlsx")).toBe("spreadsheet");
    expect(documentFileKind("noext")).toBe("other");
    expect(documentFileKind(".hidden")).toBe("other");
    expect(isInAppReadable("notes.markdown")).toBe(true);
    expect(isInAppReadable("notes.txt")).toBe(true);
    expect(isInAppReadable("deck.pdf")).toBe(false);
    expect(mimeTypeForFile("deck.pdf")).toBe("application/pdf");
    expect(mimeTypeForFile("blob.bin")).toBe("*/*");
  });

  it("formats sizes and names", () => {
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(1536)).toBe("1.5 KB");
    expect(formatFileSize(50 * 1024 * 1024)).toBe("50 MB");
    expect(fileNameFromPath("documents/财务/报表.xlsx")).toBe("报表.xlsx");
    expect(cacheSafeFileName("a/b:c.md")).toBe("a_b_c.md");
    expect(cacheSafeFileName("..")).toBe("file");
  });
});
