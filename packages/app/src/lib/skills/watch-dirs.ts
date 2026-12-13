/**
 * Pick the folders to watch for skill changes.
 *
 * A skill root that exists is watched as is. A root that is missing is
 * covered by watching its parent, so creating it is still noticed.
 *
 * `exists` can throw as well as answer false: plugin-fs rejects with
 * "forbidden path" for anything outside the granted scope, and only
 * `~/.claude/skills/**` is granted, not `~/.claude` itself. Such a path is
 * skipped. Before this, a user with no `~/.claude/skills` had the parent check
 * throw, which aborted the whole watcher, so no skill root was watched.
 */
export async function resolveWatchableDirs(
  skillDirs: readonly string[],
  exists: (path: string) => Promise<boolean>,
): Promise<string[]> {
  const safeExists = (path: string) => exists(path).catch(() => false)
  const watchable = new Set<string>()

  for (const dir of skillDirs) {
    if (await safeExists(dir)) {
      watchable.add(dir)
      continue
    }

    // Windows paths mix separators (`C:\Users\x/.claude/skills`).
    const parent = dir.replace(/[\\/][^\\/]+$/, '')
    if (parent && parent !== dir && (await safeExists(parent))) {
      watchable.add(parent)
    }
  }

  return Array.from(watchable)
}
