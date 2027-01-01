import { exists, readDir, mkdir, writeTextFile } from "@tauri-apps/plugin-fs";
import i18n from "@/lib/i18n";
import {
  buildFileMap,
  isAttachmentTarget,
  resolveWikiLink,
  wikiPageName,
  type WikiFileMap,
} from "@/lib/knowledge/wiki-link-index";

// Standalone wiki-link resolution against a knowledge tree, addressed by its
// ABSOLUTE root. Callers pass the root the open document lives under — normally
// the daemon's real `~/.amuxd[-<brand>]/teams/<id>/shared/knowledge`, the same
// directory the OSS sync engine owns. (A document opened from the workspace
// file panel arrives under the `team-knowledge` symlink instead; that path is a
// valid root too, and links resolve within whichever one the document came from
// so a click never re-opens the same file under a second path.)
//
// Maps are cached here because the store that used to own that cache is gone
// and every click would otherwise re-walk the whole tree, one IPC round-trip
// per directory.

/**
 * Depth cap for the walk. A knowledge tree can hold symlinks of its own, so
 * bound the recursion rather than hang.
 */
const MAX_DEPTH = 12;

/**
 * How long a built map stays usable. Long enough that a burst of link clicks
 * costs one walk; short enough that a teammate's freshly synced note resolves
 * without restarting the app.
 */
const CACHE_TTL_MS = 5_000;

interface WikiFiles {
  map: WikiFileMap;
  files: string[];
}

const cache = new Map<string, WikiFiles & { at: number }>();

/** Drop a cached map (or all of them) after something writes into the tree. */
function invalidateWikiFileMap(rootDir?: string): void {
  if (rootDir === undefined) {
    cache.clear();
    return;
  }
  cache.delete(rootDir);
}

async function readDirRecursive(rootPath: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string, prefix: string, depth: number) {
    if (depth > MAX_DEPTH) return;
    const entries = await readDir(dir);
    for (const entry of entries) {
      // `.trash/`, `.conflicts/`, `.obsidian/`: deleted notes, parked copies and
      // app settings, none of which a link means.
      if (entry.isDirectory && entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory) {
        await walk(`${dir}/${entry.name}`, rel, depth + 1);
      } else {
        results.push(rel);
      }
    }
  }
  await walk(rootPath, "", 0);
  return results;
}

/** Every file under `rootDir`, and the page name → relative path map over them. */
async function buildWikiFileMap(rootDir: string): Promise<WikiFiles> {
  const hit = cache.get(rootDir);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return hit;
  }
  try {
    const files = await readDirRecursive(rootDir);
    const built = { map: buildFileMap(files), files };
    cache.set(rootDir, { at: Date.now(), ...built });
    return built;
  } catch {
    // Either the dir is missing (no team onboarded yet) or the walk failed
    // midway. Deliberately not cached: an empty map parked for the whole TTL
    // would keep every link "unresolved", and callers treat that as "create a
    // new note".
    return { map: new Map(), files: [] };
  }
}

/** Absolute path of the note `target` names, or null when it does not exist. */
export async function resolveWikiLinkPath(
  rootDir: string,
  target: string,
): Promise<string | null> {
  const { map, files } = await buildWikiFileMap(rootDir);
  const rel = resolveWikiLink(map, target, files);
  return rel === null ? null : `${rootDir}/${rel}`;
}

export async function createNoteFromLink(
  rootDir: string,
  pageName: string,
): Promise<string> {
  const clean = wikiPageName(pageName);
  if (!clean) {
    throw new Error("Page name cannot be empty");
  }
  if (clean.includes("..") || clean.startsWith("/") || clean.includes("\\")) {
    throw new Error(`Invalid page name: ${pageName}`);
  }
  // `[[image.png]]` names a file; an `image.png.md` note is not it.
  if (isAttachmentTarget(clean)) {
    throw new Error(
      i18n.t("wikiLink.attachmentMissing", {
        name: clean,
        defaultValue: 'Could not find "{{name}}" in the knowledge base',
      }),
    );
  }
  // Never materialize the root itself. When it is the `team-knowledge` symlink,
  // creating it as a real directory would shadow the link for good
  // (`ensure_link_to` sees `is_dir()` and returns Fallback on every later call),
  // so notes written into it would never sync. When it is the real knowledge
  // dir, its absence means no team is onboarded yet. Either way: wait.
  if (!(await exists(rootDir))) {
    throw new Error(`Team knowledge directory is not available yet: ${rootDir}`);
  }
  const filePath = `${rootDir}/${clean}.md`;
  // Never clobber an existing note. Resolution returns an empty map on a
  // transient walk failure, which reads as "unresolved" and lands here — that
  // must not overwrite a real note with an empty frontmatter stub.
  if (await exists(filePath)) {
    return filePath;
  }
  const lastSlash = filePath.lastIndexOf("/");
  const parentDir = filePath.slice(0, lastSlash);
  // Safe now that `rootDir` is known to exist: this can only create
  // subdirectories *inside* the knowledge tree, never the root itself.
  if (parentDir !== rootDir) {
    await mkdir(parentDir, { recursive: true });
  }
  const now = new Date().toISOString();
  const content = `---\ntitle: ${clean}\ncreated: ${now}\nupdated: ${now}\n---\n\n`;
  await writeTextFile(filePath, content);
  invalidateWikiFileMap(rootDir);
  return filePath;
}
