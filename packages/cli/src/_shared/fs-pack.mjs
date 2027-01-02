import { createHash } from "node:crypto";
import { readFileSync, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";

export const MAX_KNOWLEDGE_FILES = 500;
export const MAX_KNOWLEDGE_ZIP_BYTES = 20 * 1024 * 1024;
export const ALLOWED_KNOWLEDGE_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".svg",
  ".pdf",
]);

/** Minimal key: value parser — enough for catalog.yaml, no nested structures. */
export function loadYamlish(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (v.startsWith("[") && v.endsWith("]")) {
      out[m[1]] = v
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    } else {
      out[m[1]] = v;
    }
  }
  return out;
}

/**
 * Store-only zip (no compression). Sorted walk so sha256(zip) is stable across
 * APFS vs ext4 readdir order.
 *
 * When `excludeHidden` is true, skips dot-prefixed entries (`.DS_Store`, `.git`,
 * `.env`, etc.) so partner skill packages never leak local artifacts.
 */
export function zipDir(root, { excludeHidden = false } = {}) {
  const files = [];
  function walk(rel) {
    const abs = join(root, rel);
    for (const name of readdirSync(abs).sort()) {
      if (name === "." || name === "..") continue;
      if (excludeHidden && name.startsWith(".")) continue;
      const child = rel ? `${rel}/${name}` : name;
      const st = statSync(join(root, child));
      if (st.isDirectory()) walk(child);
      else files.push({ name: child, data: readFileSync(join(root, child)) });
    }
  }
  walk("");
  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return buildStoreZip(files);
}

/**
 * Package a partner knowledge directory (`knowledgeMounts` or `knowledgeSeeds`, #2940)
 * into a deterministic store-only ZIP with strict guardrails:
 *  - rejects symlinks (no path escape)
 *  - skips hidden dot-prefixed entries (`.DS_Store`, `.git`, `.obsidian`, `.env`)
 *  - enforces allowed document/asset extensions
 *  - enforces max file count (500) and max total ZIP size (20 MiB)
 */
export function zipKnowledgeDir(
  root,
  { maxFiles = MAX_KNOWLEDGE_FILES, maxBytes = MAX_KNOWLEDGE_ZIP_BYTES } = {},
) {
  const files = [];
  function walk(rel) {
    const abs = join(root, rel);
    for (const name of readdirSync(abs).sort()) {
      if (name === "." || name === "..") continue;
      if (name.startsWith(".")) continue;
      const child = rel ? `${rel}/${name}` : name;
      const full = join(root, child);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new Error(`knowledge bundle may not contain symlinks: ${child}`);
      }
      if (lst.isDirectory()) {
        walk(child);
        continue;
      }
      if (!lst.isFile()) {
        throw new Error(`knowledge bundle contains unsupported entry: ${child}`);
      }
      const ext = extname(name).toLowerCase();
      if (!ALLOWED_KNOWLEDGE_EXTENSIONS.has(ext)) {
        throw new Error(
          `knowledge bundle file has disallowed extension (${ext || "none"}): ${child}`,
        );
      }
      files.push({ name: child, data: readFileSync(full) });
      if (files.length > maxFiles) {
        throw new Error(`knowledge bundle exceeds max file count (${maxFiles})`);
      }
    }
  }
  walk("");
  if (files.length === 0) {
    throw new Error(`knowledge bundle directory contains no allowed files: ${root}`);
  }
  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const zip = buildStoreZip(files);
  if (zip.length > maxBytes) {
    throw new Error(`knowledge bundle exceeds max size (${maxBytes} bytes): ${zip.length}`);
  }
  const contentHash = createHash("sha256").update(zip).digest("hex");
  return { zip, contentHash, size: zip.length, fileCount: files.length };
}

function buildStoreZip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    const crc = crc32(f.data);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(f.data.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    parts.push(local, f.data);

    const cen = Buffer.alloc(46 + nameBuf.length);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(f.data.length, 20);
    cen.writeUInt32LE(f.data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);
    nameBuf.copy(cen, 46);
    central.push(cen);
    offset += local.length + f.data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, centralBuf, end]);
}

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}
