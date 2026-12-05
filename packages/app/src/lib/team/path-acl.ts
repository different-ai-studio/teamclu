/**
 * Whether a sync key sits on or under an ACL prefix.
 *
 * Prefixes are stored with a trailing slash, which is what keeps
 * `documents/hr/` from covering `documents/hr-public/`. A directory key has no
 * trailing slash (`documents/hr`); a file key is the file path.
 */
export function isUnderAclPrefix(syncKey: string, prefixes: readonly string[]): boolean {
  if (!syncKey || prefixes.length === 0) return false
  const path = syncKey.endsWith('/') ? syncKey : `${syncKey}/`
  return prefixes.some((prefix) => prefix.length > 0 && (path === prefix || path.startsWith(prefix)))
}
