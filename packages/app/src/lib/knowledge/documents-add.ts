/**
 * Adding into a documents folder that this machine has not downloaded.
 *
 * The folder is only a manifest listing: nothing is on disk, and the files
 * inside it live in the daemon's `known` table, not in `files`. Creating the
 * directory locally does not download those files and does not delete them —
 * a path that is not in `files` cannot become a tombstone. Writing onto one
 * of their names would, on the next sync, push a new blob over the teammate's
 * file, so those names are treated as already taken.
 */

import { basenameOf, joinPathLike } from '@/lib/fs-path'

/**
 * Basenames of listed-but-not-downloaded files that sit directly in `targetKey`.
 *
 * A nested file (`documents/hr/old/a.pdf` when the target is `documents/hr`) is
 * not reserved here. Copying a file into `hr` does not write that nested path;
 * a folder copy asks again for the directory it is about to fill.
 */
export function reservedDocumentBasenames(
  targetKey: string | null,
  knownKeys: Iterable<string>,
): Set<string> {
  const names = new Set<string>()
  if (!targetKey) return names
  const prefix = `${targetKey}/`
  for (const key of knownKeys) {
    if (!key.startsWith(prefix)) continue
    const rest = key.slice(prefix.length)
    if (!rest || rest.includes('/')) continue
    names.add(rest)
  }
  return names
}

/**
 * First path segment of every listed file nested under `targetKey`.
 *
 * Those segments are folders that exist for the team and not yet on this
 * disk. A new folder (a mailbox, a dropped directory) must not take one of
 * those names, or the files copied into it would land on the teammate's paths.
 */
export function reservedDocumentFolderNames(
  targetKey: string | null,
  knownKeys: Iterable<string>,
): Set<string> {
  const names = new Set<string>()
  if (!targetKey) return names
  const prefix = `${targetKey}/`
  for (const key of knownKeys) {
    if (!key.startsWith(prefix)) continue
    const rest = key.slice(prefix.length)
    const slash = rest.indexOf('/')
    if (slash <= 0) continue
    names.add(rest.slice(0, slash))
  }
  return names
}

/**
 * The " copy" / " copy N" spelling an on-disk name collision already uses.
 *
 * `isTaken` is consulted for the original name and for each candidate. A name
 * that is free is returned unchanged.
 */
export function disambiguatedName(name: string, isTaken: (candidate: string) => boolean): string {
  if (!isTaken(name)) return name
  const ext = name.includes('.') ? '.' + name.split('.').pop() : ''
  const base = ext ? name.slice(0, -ext.length) : name
  const first = `${base} copy${ext}`
  if (!isTaken(first)) return first
  let n = 2
  while (isTaken(`${base} copy ${n}${ext}`)) n += 1
  return `${base} copy ${n}${ext}`
}

export function planDocumentCopies(args: {
  sources: readonly string[]
  reservedNames: ReadonlySet<string>
  onDiskNames?: ReadonlySet<string>
}): { source: string; destName: string }[] {
  const taken = new Set<string>([...args.reservedNames, ...(args.onDiskNames ?? [])])
  const copies: { source: string; destName: string }[] = []
  for (const source of args.sources) {
    const destName = disambiguatedName(basenameOf(source), (candidate) => taken.has(candidate))
    taken.add(destName)
    copies.push({ source, destName })
  }
  return copies
}

/**
 * Create `dir` when it is not on disk yet.
 *
 * Recursive, so a chain of listed-only parents appears as empty directories.
 * Nothing inside them is fetched. `exists` is checked first so a folder that
 * is already materialized is left alone.
 */
export async function ensureLocalDirectory(
  dir: string,
  deps: {
    exists: (path: string) => Promise<boolean>
    mkdir: (path: string) => Promise<void>
  },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    if (await deps.exists(dir)) return { ok: true }
    await deps.mkdir(dir)
    return { ok: true }
  } catch (error) {
    const reason =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : String(error).trim() || 'unknown error'
    return { ok: false, reason }
  }
}

/** Where a planned copy would write, given the directory it lands in. */
export function plannedCopyPath(targetDir: string, destName: string): string {
  return joinPathLike(targetDir, destName)
}
