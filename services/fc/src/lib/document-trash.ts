/**
 * 资料库 recycle bin helpers that do not need a database.
 *
 * Folders are implicit in the file sync model: a deleted folder is the set of
 * tombstoned files under its prefix. Listing groups those files back into a
 * folder when nothing live remains under that prefix.
 */

export const DOCUMENT_TRASH_TTL_DAYS = 30;

export type TrashFileRow = {
  id: string;
  originalPath: string;
  size: number;
  deletedAt: string;
  deletedBy: string | null;
  expiresAt: string;
};

export type TrashListItem = {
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
};

export function isDocumentsPath(path: string): boolean {
  return path.startsWith("documents/") && !path.endsWith("/");
}

export function isDocumentsFolderPrefix(path: string): boolean {
  return path.startsWith("documents/") && path.endsWith("/") && path !== "documents/";
}

function basename(path: string): string {
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function parentPrefix(path: string): string | null {
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  const slash = trimmed.lastIndexOf("/");
  if (slash <= 0) return null;
  const parent = trimmed.slice(0, slash + 1);
  return parent === "documents/" ? null : parent;
}

function hasLiveUnder(prefix: string, livePaths: readonly string[]): boolean {
  return livePaths.some((path) => path === prefix.slice(0, -1) || path.startsWith(prefix));
}

function trashUnder(prefix: string, files: readonly TrashFileRow[]): TrashFileRow[] {
  return files.filter((file) => file.originalPath.startsWith(prefix));
}

/**
 * Highest folder under `documents/` that is fully in the bin: every remaining
 * file under it is a trash row, and nothing live is left there.
 */
export function fullyTrashedFolder(
  filePath: string,
  trashFiles: readonly TrashFileRow[],
  livePaths: readonly string[],
): string | null {
  let candidate = parentPrefix(filePath);
  let found: string | null = null;
  while (candidate) {
    if (!hasLiveUnder(candidate, livePaths) && trashUnder(candidate, trashFiles).length > 0) {
      found = candidate;
    } else {
      break;
    }
    candidate = parentPrefix(candidate);
  }
  return found;
}

export function groupTrashItems(
  trashFiles: readonly TrashFileRow[],
  livePaths: readonly string[],
): TrashListItem[] {
  const folders = new Map<string, TrashFileRow[]>();
  const files: TrashFileRow[] = [];

  for (const file of trashFiles) {
    const folder = fullyTrashedFolder(file.originalPath, trashFiles, livePaths);
    if (folder) {
      const list = folders.get(folder) ?? [];
      list.push(file);
      folders.set(folder, list);
    } else {
      files.push(file);
    }
  }

  const items: TrashListItem[] = [];
  for (const [path, group] of folders) {
    const newest = group.reduce((a, b) => (a.deletedAt >= b.deletedAt ? a : b));
    items.push({
      id: `folder:${path}`,
      kind: "folder",
      path,
      name: basename(path),
      size: group.reduce((sum, file) => sum + file.size, 0),
      fileCount: group.length,
      deletedAt: newest.deletedAt,
      deletedBy: newest.deletedBy,
      expiresAt: group.reduce((a, b) => (a.expiresAt <= b.expiresAt ? a : b)).expiresAt,
      fileIds: group.map((file) => file.id),
    });
  }
  for (const file of files) {
    items.push({
      id: file.id,
      kind: "file",
      path: file.originalPath,
      name: basename(file.originalPath),
      size: file.size,
      fileCount: 1,
      deletedAt: file.deletedAt,
      deletedBy: file.deletedBy,
      expiresAt: file.expiresAt,
      fileIds: [file.id],
    });
  }

  items.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt) || a.path.localeCompare(b.path));
  return items;
}

/** Same " copy" spelling 资料库 already uses for import collisions. */
export function disambiguatedFileName(name: string, isTaken: (candidate: string) => boolean): string {
  if (!isTaken(name)) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot) : "";
  const base = ext ? name.slice(0, -ext.length) : name;
  const first = `${base} copy${ext}`;
  if (!isTaken(first)) return first;
  let n = 2;
  while (isTaken(`${base} copy ${n}${ext}`)) n += 1;
  return `${base} copy ${n}${ext}`;
}

export function restoreDestination(
  originalPath: string,
  livePaths: ReadonlySet<string>,
): { path: string; renamed: boolean } {
  if (!livePaths.has(originalPath)) return { path: originalPath, renamed: false };
  const slash = originalPath.lastIndexOf("/");
  const dir = originalPath.slice(0, slash + 1);
  const name = originalPath.slice(slash + 1);
  const next = disambiguatedFileName(name, (candidate) => livePaths.has(`${dir}${candidate}`));
  return { path: `${dir}${next}`, renamed: true };
}

/** Parent folders are implicit: a restore recreates them by writing the file path. */
export function missingParentPrefixes(path: string, livePaths: readonly string[]): string[] {
  const missing: string[] = [];
  let prefix = parentPrefix(path);
  while (prefix) {
    if (!hasLiveUnder(prefix, livePaths)) missing.push(prefix);
    prefix = parentPrefix(prefix);
  }
  return missing;
}
