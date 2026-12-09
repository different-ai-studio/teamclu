import * as React from 'react'

import {
  defaultLocalDaemonWorkspacePath,
  listLocalDaemonWorkspaces,
} from '@/lib/daemon/local-daemon-workspaces'

/**
 * The workspace that daemon-scoped *config* calls use: always the daemon's own
 * default workspace, never the folder this window happens to be showing.
 *
 * The daemon registers a default workspace and runs there whenever nothing
 * else is picked: gateway sessions and global cron jobs already land in it.
 * Following the window instead made "which workspace's MCP servers am I
 * editing" depend on which session was opened last (ADR-0017).
 *
 * NOT for workspace *content*: the file tree and editor show the open
 * session's seat folder (`useWorkspaceStore.workspacePath`).
 */
let cachedFallback: string | null = null
let inflight: Promise<string | null> | null = null

/**
 * The daemon's default workspace, on its own — no store involved, so the React
 * binding below can use it with nothing but the selector value it already has.
 */
async function daemonDefaultWorkspacePath(): Promise<string | null> {
  if (cachedFallback) return cachedFallback

  // Coalesced: several panels resolve this on the same paint.
  if (!inflight) {
    inflight = listLocalDaemonWorkspaces()
      .then((rows) => defaultLocalDaemonWorkspacePath(rows))
      .catch(() => null)
  }
  try {
    const resolved = await inflight
    if (resolved) cachedFallback = resolved
    return resolved
  } finally {
    inflight = null
  }
}

export async function effectiveWorkspacePath(): Promise<string | null> {
  return daemonDefaultWorkspacePath()
}

/** Drop the cached fallback — the daemon's workspace registry has changed. */
export function invalidateEffectiveWorkspacePath(): void {
  cachedFallback = null
  inflight = null
}

/** React binding for {@link effectiveWorkspacePath}. */
export function useEffectiveWorkspacePath(): string | null {
  const [path, setPath] = React.useState<string | null>(cachedFallback)

  React.useEffect(() => {
    if (path) return
    let cancelled = false
    void daemonDefaultWorkspacePath().then((resolved) => {
      if (!cancelled) setPath(resolved)
    })
    return () => {
      cancelled = true
    }
  }, [path])

  return path
}
