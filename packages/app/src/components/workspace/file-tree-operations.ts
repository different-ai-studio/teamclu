import { basenameOf, dirnameOf, isSamePath, joinPathLike, normalizePathForCompare } from '@/lib/fs-path';
import { disambiguatedName } from '@/lib/knowledge/documents-add';
import { isTauri } from '@/lib/utils';

// File operation helpers
export async function createNewFile(
  dirPath: string,
  fileName: string,
): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { writeTextFile } = await import("@tauri-apps/plugin-fs");
    const fullPath = joinPathLike(dirPath, fileName);
    // `createNew` fails on an existing file. A plain write would empty it.
    await writeTextFile(fullPath, "", { createNew: true });
    return true;
  } catch (error) {
    console.error("[FileTree] Failed to create file:", error);
    return false;
  }
}

export async function createNewFolder(
  dirPath: string,
  folderName: string,
): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { mkdir } = await import("@tauri-apps/plugin-fs");
    const fullPath = joinPathLike(dirPath, folderName);
    await mkdir(fullPath);
    return true;
  } catch (error) {
    console.error("[FileTree] Failed to create folder:", error);
    return false;
  }
}

/** Whether something is already on disk at `path`. False when that cannot be checked. */
export async function pathExists(path: string): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { exists } = await import("@tauri-apps/plugin-fs");
    return await exists(path);
  } catch {
    return false;
  }
}

/**
 * Whether renaming onto `newPath` would replace something else.
 *
 * `rename` silently replaces an existing file on every platform. A change of
 * case only is the exception: Windows and macOS report the new spelling as
 * existing because it is the same file, so the listing decides instead.
 */
async function renameWouldReplace(oldPath: string, newPath: string): Promise<boolean> {
  const { exists, readDir } = await import("@tauri-apps/plugin-fs");
  if (!(await exists(newPath))) return false;
  const fold = (path: string) => normalizePathForCompare(path).normalize("NFC").toLowerCase();
  if (fold(oldPath) !== fold(newPath)) return true;
  const name = basenameOf(newPath);
  return (await readDir(dirnameOf(newPath))).some((entry) => entry.name === name);
}

/** Rename in place. Refuses (false) when the new name is already taken. */
export async function renameItem(oldPath: string, newPath: string): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { rename } = await import("@tauri-apps/plugin-fs");
    if (await renameWouldReplace(oldPath, newPath)) return false;
    await rename(oldPath, newPath);
    return true;
  } catch (error) {
    console.error("[FileTree] Failed to rename:", error);
    return false;
  }
}

export async function deleteItem(
  path: string,
  isDirectory: boolean,
  _workspacePath?: string,
): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { remove } = await import("@tauri-apps/plugin-fs");
    await remove(path, { recursive: isDirectory });
    return true;
  } catch (error) {
    console.error("[FileTree] Failed to delete:", error);
    return false;
  }
}

export async function revealInFileManager(path: string): Promise<void> {
  if (!isTauri()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("show_in_folder", { path });
  } catch {
    // Fallback: try shell open on the parent directory
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(dirnameOf(path));
    } catch (error) {
      console.error("[FileTree] Failed to reveal in file manager:", error);
    }
  }
}

/** @deprecated Use {@link revealInFileManager}. */
export const revealInFinder = revealInFileManager;

export async function openWithDefaultApp(path: string): Promise<void> {
  if (!isTauri()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_with_default_app", { path });
  } catch (error) {
    console.error("[FileTree] Failed to open with default app:", error);
  }
}

export async function openInTerminal(dirPath: string): Promise<void> {
  if (!isTauri()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_in_terminal", { path: dirPath });
  } catch (error) {
    console.error("[FileTree] Failed to open terminal:", error);
  }
}

/** Move into `toDir`. Refuses (false) when that name is already taken there. */
export async function moveItem(fromPath: string, toDir: string): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { exists, rename } = await import("@tauri-apps/plugin-fs");
    const fileName = basenameOf(fromPath);
    const newPath = joinPathLike(toDir, fileName);
    if (isSamePath(fromPath, newPath)) return false;
    if (await exists(newPath)) return false;
    await rename(fromPath, newPath);
    return true;
  } catch (error) {
    console.error("[FileTree] Failed to move item:", error);
    return false;
  }
}

export type CopyItemResult = { ok: true } | { ok: false; reason: string }
export type CopyItemDestinationResult =
  | { ok: true; destPath: string }
  | { ok: false; reason: string }

export type CopyItemOptions = {
  /**
   * Basenames that must not be written in the target, even when nothing is on
   * disk there yet. A teammate's file that this machine has not downloaded is
   * one of these: writing its path would push a new blob over theirs.
   */
  reservedNames?: ReadonlySet<string>
  /**
   * Reserved basenames for a directory this copy creates and then fills.
   * Applied to the children, not to the directory's own name.
   */
  reservedIn?: (dir: string) => ReadonlySet<string>
  /**
   * Optional preferred basename at the destination (still disambiguated if
   * that name already exists on disk or in `reservedNames`).
   */
  destName?: string
}

async function pickCopyName(
  name: string,
  targetDir: string,
  reserved: ReadonlySet<string> | undefined,
  exists: (path: string) => Promise<boolean>,
): Promise<string> {
  const seen = new Set<string>()
  let candidate = name
  for (;;) {
    const onDisk = await exists(joinPathLike(targetDir, candidate))
    if (!onDisk && !reserved?.has(candidate) && !seen.has(candidate)) return candidate
    seen.add(candidate)
    const next = disambiguatedName(name, (option) => reserved?.has(option) === true || seen.has(option))
    if (next === candidate) return candidate
    candidate = next
  }
}

function copyErrorReason(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  const text = String(error).trim()
  return text || 'unknown error'
}

/**
 * Recursively copy a file or directory into `targetDir` and return the created
 * destination path on success.
 */
export async function copyItemToDestination(
  sourcePath: string,
  targetDir: string,
  options?: CopyItemOptions,
): Promise<CopyItemDestinationResult> {
  if (!isTauri()) return { ok: false, reason: 'not-desktop' }
  try {
    const { exists, readDir, readFile, writeFile, mkdir } = await import("@tauri-apps/plugin-fs");
    // The name comes from the last segment under either separator: the file
    // dialog hands back `C:\…` on Windows, and cutting at `/` alone used the
    // whole path as the name, so the write failed on the colon.
    const name = options?.destName?.trim() || basenameOf(sourcePath);
    // On-disk collisions and listed-but-not-downloaded names share one
    // spelling (" copy", then " copy N"). The listed name is never written.
    const destName = await pickCopyName(name, targetDir, options?.reservedNames, exists);
    const destPath = joinPathLike(targetDir, destName);

    // Check if source is a directory. A rejection here is what a file looks
    // like to readDir, so the byte copy is the fallback — the same split the
    // picker import uses. A directory that fails later (a child, a mkdir)
    // returns that failure instead of being rewritten as an empty file.
    try {
      const entries = await readDir(sourcePath);
      await mkdir(destPath);
      const childOptions: CopyItemOptions | undefined = options?.reservedIn
        ? { reservedNames: options.reservedIn(destPath), reservedIn: options.reservedIn }
        : undefined
      for (const entry of entries) {
        const childPath = joinPathLike(sourcePath, entry.name);
        const child = await copyItemToDestination(childPath, destPath, childOptions);
        if (!child.ok) return child;
      }
      return { ok: true, destPath };
    } catch {
      const bytes = await readFile(sourcePath);
      await writeFile(destPath, bytes);
      return { ok: true, destPath };
    }
  } catch (error) {
    console.error("[FileTree] Failed to copy item:", error);
    return { ok: false, reason: copyErrorReason(error) };
  }
}

/**
 * Recursively copy a file or directory into `targetDir`.
 *
 * The `reason` is the filesystem error the caller can show. It is not a new
 * format restriction — a path the copy cannot read (missing, not permitted)
 * says so, and everything else is copied.
 */
export async function copyItemWithReason(
  sourcePath: string,
  targetDir: string,
  options?: CopyItemOptions,
): Promise<CopyItemResult> {
  const result = await copyItemToDestination(sourcePath, targetDir, options);
  return result.ok ? { ok: true } : result;
}

/** Recursively copy a file or directory to a target directory */
export async function copyItem(sourcePath: string, targetDir: string): Promise<boolean> {
  return (await copyItemWithReason(sourcePath, targetDir)).ok
}

/** Copy files from external paths (e.g. Finder drag-drop) into a target directory */
export async function copyExternalFiles(sourcePaths: string[], targetDir: string): Promise<boolean> {
  if (!isTauri() || sourcePaths.length === 0) return false;
  try {
    let allSuccess = true;
    for (const sourcePath of sourcePaths) {
      const success = await copyItem(sourcePath, targetDir);
      if (!success) allSuccess = false;
    }
    return allSuccess;
  } catch (error) {
    console.error("[FileTree] Failed to copy external files:", error);
    return false;
  }
}

/** Duplicate a file or folder in the same directory (appends " copy" / " copy N") */
export async function duplicateItem(sourcePath: string): Promise<boolean> {
  if (!isTauri()) return false;
  return copyItem(sourcePath, dirnameOf(sourcePath));
}

function isFsScopeError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('forbidden path:');
}

/** Read file content for undo backup (text files only) */
export async function readFileContent(
  workspacePath: string,
  path: string,
): Promise<string | undefined> {
  if (!isTauri()) return undefined;
  try {
    const { readTextFile } = await import("@tauri-apps/plugin-fs");
    return await readTextFile(path);
  } catch (error) {
    if (!isFsScopeError(error)) {
      return undefined; // Binary or unreadable
    }

    try {
      const { invoke } = await import("@tauri-apps/api/core");
      return await invoke<string>("read_workspace_text_file", { workspacePath, path });
    } catch {
      return undefined;
    }
  }
}
