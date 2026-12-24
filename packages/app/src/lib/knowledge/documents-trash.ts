/**
 * 资料库 delete → recycle bin.
 *
 * Downloaded files are removed from disk; the daemon tombstones them and the
 * server records the recycle-bin row. Files this machine has not downloaded
 * live only in the daemon `known` table, so they are tombstoned through the
 * Cloud API instead.
 */

export function knownDocumentKeysUnder(
  syncKey: string,
  knownKeys: Iterable<string>,
  isDirectory: boolean,
): string[] {
  if (!isDirectory) {
    for (const key of knownKeys) {
      if (key === syncKey) return [syncKey]
    }
    return []
  }
  const prefix = syncKey.endsWith('/') ? syncKey : `${syncKey}/`
  const out: string[] = []
  for (const key of knownKeys) {
    if (key === syncKey || key.startsWith(prefix)) out.push(key)
  }
  return out
}
