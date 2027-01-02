/**
 * Read-only ZIP manifest listing and single-file extraction for partner
 * knowledge mounts (`knowledge/_partner/<provider>/<mountKey>/...`).
 *
 * Used by `team-documents.ts` so clients without a local `amuxd` daemon
 * (Web / iOS / Expo) can browse and download partner-managed knowledge files
 * through the existing `/v1/teams/:teamId/documents` endpoints.
 */

import { fromBufferPromise } from "yauzl";

const MAX_FILES = 500;
const MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_EXPANDED_BYTES = 50 * 1024 * 1024;
const MANIFEST_CACHE_MAX_ENTRIES = 128;

export interface PartnerZipFileEntry {
  relPath: string;
  size: number;
}

export interface ParsedPartnerKnowledgeDocPath {
  provider: string;
  mountKey: string;
  relPath: string;
}

/**
 * Parse `knowledge/_partner/<provider>/<mountKey>/<relPath>` for read-only
 * browsing/download projection. Returns `null` for ordinary team documents.
 */
export function parsePartnerKnowledgeDocPath(
  syncPath: string,
): ParsedPartnerKnowledgeDocPath | null {
  const parts = syncPath.split("/");
  if (parts.length < 5) return null;
  if (parts[0] !== "knowledge") return null;
  if (parts[1].toLowerCase() !== "_partner") return null;
  const provider = parts[2];
  const mountKey = parts[3];
  const relPath = parts.slice(4).join("/");
  if (!provider || !mountKey || !relPath) return null;
  return { provider, mountKey, relPath };
}

function isSymlinkEntry(externalFileAttributes: number): boolean {
  const unixMode = (externalFileAttributes >>> 16) & 0o170000;
  return unixMode === 0o120000;
}

/**
 * Normalize and validate a relative path inside a partner knowledge zip.
 * Matches `amuxd`'s rules: rejects traversal, absolute/drive paths, backslashes,
 * control chars, and skips dot-prefixed hidden segments.
 */
export function sanitizePartnerZipRelPath(rawName: string): string | null {
  if (!rawName || rawName.endsWith("/")) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\\]/.test(rawName)) return null;
  if (rawName.startsWith("/") || /^[a-zA-Z]:/.test(rawName)) return null;
  const segments = rawName.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
    if (seg.startsWith(".")) return null;
  }
  return segments.join("/");
}

/** List safe files inside a partner knowledge zip, sorted by relative path. */
export async function listPartnerZipEntries(
  zipBytes: Buffer,
): Promise<PartnerZipFileEntry[]> {
  const zip = await fromBufferPromise(zipBytes, { lazyEntries: true });
  const entries: PartnerZipFileEntry[] = [];
  let totalExpanded = 0;
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName.endsWith("/")) continue;
      if (isSymlinkEntry(entry.externalFileAttributes)) continue;
      const relPath = sanitizePartnerZipRelPath(entry.fileName);
      if (!relPath) continue;
      const size = Number(entry.uncompressedSize ?? 0);
      if (!Number.isFinite(size) || size < 0 || size > MAX_SINGLE_FILE_BYTES) continue;
      totalExpanded += size;
      if (totalExpanded > MAX_TOTAL_EXPANDED_BYTES) break;
      entries.push({ relPath, size });
      if (entries.length >= MAX_FILES) break;
    }
  } finally {
    zip.close();
  }
  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return entries;
}

/** Extract one file's bytes from a partner knowledge zip by exact relative path. */
export async function extractPartnerZipEntry(
  zipBytes: Buffer,
  targetRelPath: string,
): Promise<Buffer | null> {
  const normalizedTarget = sanitizePartnerZipRelPath(targetRelPath);
  if (!normalizedTarget) return null;

  const zip = await fromBufferPromise(zipBytes, { lazyEntries: true });
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName.endsWith("/")) continue;
      if (isSymlinkEntry(entry.externalFileAttributes)) continue;
      const relPath = sanitizePartnerZipRelPath(entry.fileName);
      if (relPath !== normalizedTarget) continue;

      const stream = await zip.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      let readBytes = 0;
      for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        readBytes += buf.length;
        if (readBytes > MAX_SINGLE_FILE_BYTES) {
          stream.destroy();
          return null;
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks);
    }
    return null;
  } finally {
    zip.close();
  }
}

const manifestCache = new Map<string, PartnerZipFileEntry[]>();

export function clearPartnerZipManifestCache(): void {
  manifestCache.clear();
}

export async function getCachedPartnerZipEntries(
  cacheKey: string,
  loadZipBytes: () => Promise<Buffer | null>,
): Promise<PartnerZipFileEntry[]> {
  const hit = manifestCache.get(cacheKey);
  if (hit) return hit;

  const zipBytes = await loadZipBytes();
  if (!zipBytes) return [];

  const entries = await listPartnerZipEntries(zipBytes);
  if (manifestCache.size >= MANIFEST_CACHE_MAX_ENTRIES) {
    const oldest = manifestCache.keys().next().value;
    if (oldest !== undefined) manifestCache.delete(oldest);
  }
  manifestCache.set(cacheKey, entries);
  return entries;
}
