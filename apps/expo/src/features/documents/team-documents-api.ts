import { cloudApiBaseUrl, createCloudApiClient } from "../../lib/cloud-api/client";

/**
 * Read-only browse of the team's synced files for a client with no sync
 * engine. Serves `GET /v1/teams/{teamId}/documents` (`listTeamDocuments`) and
 * `GET /v1/teams/{teamId}/documents/download` (`getTeamDocumentDownload`).
 *
 * The server answers a flat, path-sorted list with the caller's ACL already
 * applied — a restricted folder is absent, not marked — so the folder tree is
 * built here, from paths alone (`buildDocumentTree`).
 */

/** The two synced roots: 资料库 (`documents/`) and 知识库 (`knowledge/`). */
export type TeamDocumentRoot = "documents" | "knowledge";

export type TeamDocumentFile = {
  /** Full sync path, root included: `documents/财务/报表.xlsx`. */
  path: string;
  size: number;
  version: number;
  updatedAt: string | null;
  /** Actor id of the last writer. */
  updatedBy: string | null;
};

export type TeamDocumentListing = {
  root: TeamDocumentRoot;
  /** The server stops at 5000 rows; true when there were more. */
  truncated: boolean;
  items: TeamDocumentFile[];
};

export type TeamDocumentDownload = {
  path: string;
  size: number;
  version: number;
  updatedAt: string | null;
  /** Signed URL for the current bytes; expires after `ttlSec` (900 s). */
  downloadUrl: string;
  ttlSec: number;
};

type CloudDocumentRow = {
  path: string;
  size?: number | null;
  version?: number | null;
  updatedAt?: string | null;
  updatedBy?: string | null;
};

type CloudDocumentListing = {
  root?: string | null;
  truncated?: boolean | null;
  items?: CloudDocumentRow[] | null;
};

type CloudDocumentDownload = {
  path: string;
  size?: number | null;
  version?: number | null;
  updatedAt?: string | null;
  downloadUrl: string;
  ttlSec?: number | null;
};

export type TeamDocumentsApi = {
  listDocuments: (teamId: string, root: TeamDocumentRoot) => Promise<TeamDocumentListing>;
  /** Throws `CloudApiError` with status 404 when missing or not visible. */
  getDownload: (teamId: string, path: string) => Promise<TeamDocumentDownload>;
};

export function createTeamDocumentsApi(args: {
  getAccessToken: () => Promise<string | null>;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): TeamDocumentsApi {
  const client = createCloudApiClient({
    baseUrl: args.baseUrl ?? cloudApiBaseUrl(),
    getAccessToken: args.getAccessToken,
    fetchImpl: args.fetchImpl,
  });

  return {
    async listDocuments(teamId, root) {
      if (!teamId) return { root, truncated: false, items: [] };
      const page = await client.get<CloudDocumentListing>(
        `/v1/teams/${encodeURIComponent(teamId)}/documents?root=${encodeURIComponent(root)}`,
      );
      return {
        root: page.root === "knowledge" || page.root === "documents" ? page.root : root,
        truncated: page.truncated === true,
        items: (page.items ?? [])
          .filter((row) => typeof row.path === "string" && row.path.length > 0)
          .map((row) => ({
            path: row.path,
            size: row.size ?? 0,
            version: row.version ?? 0,
            updatedAt: row.updatedAt ?? null,
            updatedBy: row.updatedBy ?? null,
          })),
      };
    },

    async getDownload(teamId, path) {
      const row = await client.get<CloudDocumentDownload>(
        `/v1/teams/${encodeURIComponent(teamId)}/documents/download?path=${encodeURIComponent(path)}`,
      );
      return {
        path: row.path,
        size: row.size ?? 0,
        version: row.version ?? 0,
        updatedAt: row.updatedAt ?? null,
        downloadUrl: row.downloadUrl,
        ttlSec: row.ttlSec ?? 900,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Folder tree (pure)
// ---------------------------------------------------------------------------

export type DocumentFolderNode = {
  /** Last segment; "" for the root. */
  name: string;
  /** Path below the root, without the root prefix: "" or `财务/2026`. */
  path: string;
  folders: DocumentFolderNode[];
  files: DocumentFileEntry[];
  /** Files anywhere below this folder. */
  fileCount: number;
  /** Newest `updatedAt` anywhere below, or null. */
  updatedAt: string | null;
};

export type DocumentFileEntry = {
  name: string;
  /** Full sync path, root included — what the download endpoint takes. */
  path: string;
  size: number;
  version: number;
  updatedAt: string | null;
};

export type DocumentEntry =
  | ({ kind: "folder" } & DocumentFolderNode)
  | ({ kind: "file" } & DocumentFileEntry);

function compareNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function newer(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/** `documents/财务/报表.xlsx` → `报表.xlsx`. */
export function fileNameFromPath(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/**
 * Builds the folder tree for one root from the server's flat rows. Rows
 * outside `<root>/` are ignored; folders exist only because a file sits under
 * them (the sync manifest has no empty folders). Each level is sorted with
 * folders before files, both by a locale-aware, number-aware compare.
 */
export function buildDocumentTree(
  items: ReadonlyArray<TeamDocumentFile>,
  root: TeamDocumentRoot,
): DocumentFolderNode {
  const prefix = `${root}/`;
  const top: DocumentFolderNode = {
    name: "",
    path: "",
    folders: [],
    files: [],
    fileCount: 0,
    updatedAt: null,
  };
  const byPath = new Map<string, DocumentFolderNode>([["", top]]);

  const folderFor = (segments: string[]): DocumentFolderNode => {
    let node = top;
    let path = "";
    for (const segment of segments) {
      path = path ? `${path}/${segment}` : segment;
      let child = byPath.get(path);
      if (!child) {
        child = { name: segment, path, folders: [], files: [], fileCount: 0, updatedAt: null };
        byPath.set(path, child);
        node.folders.push(child);
      }
      node = child;
    }
    return node;
  };

  for (const item of items) {
    if (!item.path.startsWith(prefix)) continue;
    const segments = item.path.slice(prefix.length).split("/").filter(Boolean);
    const name = segments.pop();
    if (!name) continue;
    const parent = folderFor(segments);
    parent.files.push({
      name,
      path: item.path,
      size: item.size,
      version: item.version,
      updatedAt: item.updatedAt,
    });
    // Roll the count and the newest time up every ancestor.
    let walk = "";
    const chain = [top, ...segments.map((segment) => {
      walk = walk ? `${walk}/${segment}` : segment;
      return byPath.get(walk) as DocumentFolderNode;
    })];
    for (const node of chain) {
      node.fileCount += 1;
      node.updatedAt = newer(node.updatedAt, item.updatedAt);
    }
  }

  for (const node of byPath.values()) {
    node.folders.sort((a, b) => compareNames(a.name, b.name));
    node.files.sort((a, b) => compareNames(a.name, b.name));
  }
  return top;
}

/** The folder at `path` (below the root), or null when it no longer exists. */
export function findDocumentFolder(
  tree: DocumentFolderNode,
  path: string,
): DocumentFolderNode | null {
  const segments = path.split("/").filter(Boolean);
  let node: DocumentFolderNode | undefined = tree;
  for (const segment of segments) {
    node = node.folders.find((folder) => folder.name === segment);
    if (!node) return null;
  }
  return node;
}

/** One folder's rows as a list: folders first, then files. */
export function documentEntries(folder: DocumentFolderNode): DocumentEntry[] {
  return [
    ...folder.folders.map((node) => ({ kind: "folder" as const, ...node })),
    ...folder.files.map((file) => ({ kind: "file" as const, ...file })),
  ];
}

// ---------------------------------------------------------------------------
// File helpers (pure)
// ---------------------------------------------------------------------------

export type DocumentFileKind =
  | "markdown"
  | "text"
  | "pdf"
  | "image"
  | "spreadsheet"
  | "presentation"
  | "word"
  | "code"
  | "audio"
  | "video"
  | "archive"
  | "other";

const KIND_BY_EXTENSION: Record<string, DocumentFileKind> = {
  md: "markdown",
  markdown: "markdown",
  txt: "text",
  pdf: "pdf",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  heic: "image",
  svg: "image",
  xls: "spreadsheet",
  xlsx: "spreadsheet",
  csv: "spreadsheet",
  numbers: "spreadsheet",
  ppt: "presentation",
  pptx: "presentation",
  key: "presentation",
  doc: "word",
  docx: "word",
  pages: "word",
  rtf: "word",
  json: "code",
  yaml: "code",
  yml: "code",
  toml: "code",
  js: "code",
  ts: "code",
  tsx: "code",
  py: "code",
  sh: "code",
  html: "code",
  css: "code",
  mp3: "audio",
  m4a: "audio",
  wav: "audio",
  mp4: "video",
  mov: "video",
  zip: "archive",
  gz: "archive",
  tar: "archive",
  "7z": "archive",
  rar: "archive",
};

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function documentFileKind(name: string): DocumentFileKind {
  return KIND_BY_EXTENSION[fileExtension(name)] ?? "other";
}

/** `.md`, `.markdown` and `.txt` render in the app; everything else is handed off. */
export function isInAppReadable(name: string): boolean {
  const kind = documentFileKind(name);
  return kind === "markdown" || kind === "text";
}

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  json: "application/json",
  html: "text/html",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  mp4: "video/mp4",
  mov: "video/quicktime",
  zip: "application/zip",
};

/** Best-effort MIME type for handing a file to another app; `*\/*` when unknown. */
export function mimeTypeForFile(name: string): string {
  return MIME_BY_EXTENSION[fileExtension(name)] ?? "*/*";
}

/**
 * Whether the bytes are a legacy `AMXC` envelope: knowledge written before it
 * went plaintext (ADR-0008) is stored encrypted under the team key, which this
 * client does not have. Magic is ASCII `AMXC` then a version byte 0x01 / 0x02.
 */
export function isLegacyEncryptedBlob(head: ArrayLike<number>): boolean {
  return (
    head.length >= 5 &&
    head[0] === 0x41 &&
    head[1] === 0x4d &&
    head[2] === 0x58 &&
    head[3] === 0x43 &&
    (head[4] === 0x01 || head[4] === 0x02)
  );
}

/** `1536` → `1.5 KB`. Binary units, one decimal under 10. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value < 10 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

/**
 * A file name safe to use as the last segment of a cache path. Keeps CJK and
 * spaces (the share sheet shows this name), drops path separators and control
 * characters.
 */
export function cacheSafeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:\u0000-\u001f]/g, "_").trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "file";
}
