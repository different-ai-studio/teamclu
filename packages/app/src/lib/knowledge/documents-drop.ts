/**
 * OS drag-and-drop into 资料库.
 *
 * Tauri's `dragDropEnabled` takes the drop before HTML5 does, so a folder
 * never arrives as a `webkitGetAsEntry` directory. Finder, Explorer, and
 * Linux file managers all deliver real paths on `tauri://drag-drop` — Linux
 * sometimes as `file://` URIs (percent-encoded, occasionally several in one
 * uri-list line). This module turns those into the same copy the Add
 * files / Add folder picker already runs.
 *
 * Where a drop lands:
 * - on a folder row in 资料库 → that folder
 * - on a file row → that file's parent folder
 * - on the empty library, or on the pane but not on a folder (the gap under
 *   the last row, padding) → the library root
 *   That last case is the default when the target is ambiguous. It is the
 *   same directory the empty-state "Add files…" action writes to.
 * - outside the 资料库 pane → not this import
 * - on 知识库 → refused by the caller; nothing is copied into the wiki
 */

import { fileUrlToPath } from '@/lib/messages/chat-open-target'
import { basenameOf, dirnameOf, isPathAtOrUnder, isSamePath } from '@/lib/fs-path'
import { isPointOverElement } from '@/lib/ui/chat-file-drop'
import { fsScopeDirsForPicked } from '@/lib/knowledge/documents-import'

export type DropNode = { path: string; type: 'file' | 'directory' }

export type DocumentsImportFailure = {
  path: string
  name: string
  reason: string
}

export type DocumentsImportOutcome = {
  copied: number
  failures: DocumentsImportFailure[]
}

type Translate = (key: string, options?: Record<string, unknown> | string) => string

/**
 * One OS drop entry → a filesystem path.
 *
 * Plain paths (macOS `/Users/…`, Windows `C:\…` or `C:/…`, Linux `/home/…`)
 * pass through. `file://` URIs are decoded, including Windows drive letters
 * (`file:///C:/…`) and percent-encoded names (`My%20Folder`).
 */
export function normalizeOsDropPath(raw: string): string | null {
  const value = raw.trim().replace(/^["']|["']$/g, '')
  if (!value) return null
  const path = value.toLowerCase().startsWith('file:') ? fileUrlToPath(value) : value
  // `file:///` decodes to `/`. That is not a file the user dragged.
  if (!path || path === '/' || path === '\\') return null
  return path
}

/**
 * Every path in a drop, split the way a Linux uri-list can pack several
 * `file://` lines into one string.
 */
export function normalizeOsDropPaths(raw: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    for (const piece of item.split(/[\r\n]+/)) {
      const path = normalizeOsDropPath(piece)
      if (!path || seen.has(path)) continue
      seen.add(path)
      out.push(path)
    }
  }
  return out
}

/** The row under the cursor, when it is one of this tree's nodes. */
export function nodeFromDropHit(
  element: Element | null,
  flatNodes: ReadonlyArray<{ node: DropNode }>,
): DropNode | null {
  const row = element?.closest('[data-path]')
  const path = row?.getAttribute('data-path')
  if (!path) return null
  const found = flatNodes.find((entry) => isSamePath(entry.node.path, path))
  if (!found) return null
  if (found.node.type !== 'file' && found.node.type !== 'directory') return null
  return { path: found.node.path, type: found.node.type }
}

/**
 * Directory a 资料库 drop imports into, or null when the pointer is not over
 * this library.
 *
 * Over the pane but not on a folder — the empty library, the gap below the
 * rows, a file whose parent is the root — the library root is the target.
 */
export function resolveLibraryDropTarget(args: {
  overPane: boolean
  hit: DropNode | null
  treeRoot: string
}): string | null {
  if (!args.overPane) return null
  const { hit, treeRoot } = args
  if (hit?.type === 'directory' && isPathAtOrUnder(hit.path, treeRoot)) {
    return hit.path
  }
  if (hit?.type === 'file') {
    const parent = dirnameOf(hit.path)
    if (parent && isPathAtOrUnder(parent, treeRoot)) return parent
  }
  return treeRoot
}

export function isOverDropPane(
  position: { x: number; y: number },
  pane: Element | null,
  elementAtPoint: Element | null,
): boolean {
  if (!pane) return false
  if (isPointOverElement(position, pane)) return true
  return Boolean(elementAtPoint && pane.contains(elementAtPoint))
}

/**
 * True when the pointer is over 资料库 or 知识库, so the workspace file tree
 * must leave the drop alone.
 *
 * Geometry is checked as well as `elementFromPoint`: during a native drag the
 * hit-test under the cursor can miss the pane the pointer is geometrically on.
 */
export function isOverDocumentsOrKnowledgePane(
  position: { x: number; y: number },
  elementAtPoint: Element | null,
  panes: Iterable<Element>,
): boolean {
  const marked = elementAtPoint?.closest('[data-library-drop]')
  const direct = marked?.getAttribute('data-library-drop')
  if (direct === 'documents' || direct === 'knowledge') return true
  if (direct === 'workspace') return false
  for (const pane of panes) {
    const kind = pane.getAttribute('data-library-drop')
    if (kind !== 'documents' && kind !== 'knowledge') continue
    if (isPointOverElement(position, pane)) return true
  }
  return false
}

export async function importPathsIntoDirectory(
  sources: readonly string[],
  targetDir: string,
  deps: {
    allowScope: (paths: string[]) => Promise<void>
    copy: (source: string, targetDir: string) => Promise<{ ok: true } | { ok: false; reason: string }>
  },
): Promise<DocumentsImportOutcome> {
  const failures: DocumentsImportFailure[] = []
  const readable: string[] = []
  for (const item of sources) {
    const pieces = item.split(/[\r\n]+/)
    const anyPiece = pieces.some((piece) => piece.trim().length > 0)
    if (!anyPiece) continue
    for (const piece of pieces) {
      const path = normalizeOsDropPath(piece)
      if (!path) {
        if (piece.trim()) {
          failures.push({ path: piece.trim(), name: piece.trim(), reason: 'unreadable-path' })
        }
        continue
      }
      if (!readable.includes(path)) readable.push(path)
    }
  }

  if (readable.length === 0) {
    return { copied: 0, failures }
  }

  // Same grant as the picker. `safe_open_dialog` does not scope the path, and
  // neither does Tauri's drop (asset protocol only). A file is covered by its
  // parent; a folder is covered by granting the folder. The grant is recursive.
  await deps.allowScope(fsScopeDirsForPicked(readable))

  let copied = 0
  for (const source of readable) {
    // Copying a directory into itself or its own subtree would recurse until
    // the disk fills. The picker applies the same guard.
    if (isPathAtOrUnder(targetDir, source)) {
      failures.push({
        path: source,
        name: basenameOf(source),
        reason: 'into-self',
      })
      continue
    }
    const result = await deps.copy(source, targetDir)
    if (result.ok) copied++
    else failures.push({ path: source, name: basenameOf(source), reason: result.reason })
  }
  return { copied, failures }
}

function failureLine(failure: DocumentsImportFailure, t: Translate): string {
  if (failure.reason === 'into-self') {
    return t('fileExplorer.libraryDropIntoSelf', "Can't drop a folder into itself")
  }
  if (failure.reason === 'unreadable-path') {
    return t('fileExplorer.libraryDropUnreadable', 'That path could not be read')
  }
  if (failure.reason.includes('forbidden path')) {
    return t('fileExplorer.libraryDropForbidden', {
      defaultValue: 'No permission to read "{{name}}"',
      name: failure.name,
    })
  }
  if (/not found|no such file|os error 2|enoent|系统找不到/i.test(failure.reason)) {
    return t('fileExplorer.libraryDropMissing', {
      defaultValue: 'Could not find "{{name}}"',
      name: failure.name,
    })
  }
  return t('fileExplorer.libraryDropItemFailed', {
    defaultValue: '"{{name}}": {{reason}}',
    name: failure.name,
    reason: failure.reason,
  })
}

/**
 * Success, partial failure, or total failure. `intoFolderName` is null when
 * the drop landed on the library root.
 */
export function documentsDropMessage(
  outcome: DocumentsImportOutcome,
  intoFolderName: string | null,
  t: Translate,
): { level: 'success' | 'error'; message: string } {
  const detail = outcome.failures.slice(0, 3).map((failure) => failureLine(failure, t)).join(' ')
  const nothingReadable =
    outcome.copied === 0 &&
    (outcome.failures.length === 0 || outcome.failures.every((failure) => failure.reason === 'unreadable-path'))
  if (nothingReadable) {
    return {
      level: 'error',
      message: t(
        'fileExplorer.libraryDropNoPaths',
        'No file path came through. Drop files or folders from Finder, Explorer, or your file manager.',
      ),
    }
  }
  if (outcome.copied === 0) {
    return {
      level: 'error',
      message: t('fileExplorer.libraryDropFailed', {
        defaultValue: 'Could not add the dropped items. {{detail}}',
        detail,
      }),
    }
  }
  if (outcome.failures.length > 0) {
    return {
      level: 'error',
      message: t('fileExplorer.libraryDropPartial', {
        defaultValue: 'Added {{copied}} item(s); {{failed}} could not be added. {{detail}}',
        copied: outcome.copied,
        failed: outcome.failures.length,
        detail,
      }),
    }
  }
  if (intoFolderName) {
    return {
      level: 'success',
      message: t('fileExplorer.libraryDropImportedInto', {
        defaultValue: 'Added {{count}} item(s) to "{{folder}}"',
        count: outcome.copied,
        folder: intoFolderName,
      }),
    }
  }
  return {
    level: 'success',
    message: t('fileExplorer.libraryDropImported', {
      defaultValue: 'Added {{count}} item(s) to Documents',
      count: outcome.copied,
    }),
  }
}
