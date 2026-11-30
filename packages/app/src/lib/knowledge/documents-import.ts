import { dirnameOf, isSamePath, joinPathLike } from '@/lib/fs-path'
import { teamSyncKeyForPath } from '@/lib/team/team-skill-paths'

/**
 * Whether `path` is 资料库 itself or a folder inside it.
 *
 * Import (files, a folder, an email folder) belongs here and only here.
 * 知识库 is written in the app, so the same empty pane must not offer it.
 * The documents root's sync key is `documents` — it does not start with
 * `documents/` — and the workspace link `team-documents` is the root itself,
 * which has no relative key. Both are the library the empty-state click lands on.
 */
export function isDocumentsImportTarget(
  path: string,
  opts: { syncRoot?: string | null; workspacePath?: string | null } = {},
): boolean {
  const key = teamSyncKeyForPath(path, opts)
  if (key === 'documents' || (key?.startsWith('documents/') ?? false)) return true
  if (!opts.workspacePath) return false
  return isSamePath(path, joinPathLike(opts.workspacePath, 'team-documents'))
}

/**
 * Directories to grant before reading a path the user just picked.
 *
 * `safe_open_dialog` does not go through Tauri's dialog plugin, so a pick is
 * not scoped on its own. A file is covered by its parent; a mailbox folder is
 * covered by granting the folder (the grant is recursive). Both are included
 * because the caller does not yet know which one the path is.
 */
export function fsScopeDirsForPicked(paths: string[]): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  for (const path of paths) {
    for (const candidate of [path, dirnameOf(path)]) {
      if (!candidate || seen.has(candidate)) continue
      seen.add(candidate)
      dirs.push(candidate)
    }
  }
  return dirs
}
