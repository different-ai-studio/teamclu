import * as React from 'react'

import {
  defaultLocalDaemonWorkspacePath,
  listLocalDaemonWorkspaces,
} from '@/lib/daemon/local-daemon-workspaces'
import { useWorkspaceStore } from '@/stores/workspace'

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
let cacheGeneration = 0
const cacheListeners = new Set<() => void>()

function bumpCacheGeneration(): void {
  cacheGeneration += 1
  for (const listener of cacheListeners) listener()
}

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
  // A remember/invalidate while this request is in flight makes its answer
  // stale: it must neither overwrite the newer cache nor clear a newer request.
  const request = inflight
  const generation = cacheGeneration
  try {
    const resolved = await request
    if (generation !== cacheGeneration) return cachedFallback
    if (resolved) cachedFallback = resolved
    return resolved
  } finally {
    if (inflight === request) inflight = null
  }
}

export async function effectiveWorkspacePath(): Promise<string | null> {
  return daemonDefaultWorkspacePath()
}

/**
 * Sync peek of the cached daemon default. Empty until something has resolved
 * or {@link rememberEffectiveWorkspacePath} seeded it — never blocks.
 */
export function peekEffectiveWorkspacePath(): string | null {
  return cachedFallback
}

/**
 * Pin the daemon-default path we already know (e.g. after the user sets a new
 * default in settings) so draft catalog / readiness do not keep reading the
 * previous folder from {@link cachedFallback}.
 */
export function rememberEffectiveWorkspacePath(path: string | null | undefined): void {
  cachedFallback = path?.trim() || null
  inflight = null
  bumpCacheGeneration()
}

/** Drop the cached fallback — the daemon's workspace registry has changed. */
export function invalidateEffectiveWorkspacePath(): void {
  cachedFallback = null
  inflight = null
  bumpCacheGeneration()
}

/** React binding for {@link effectiveWorkspacePath}. */
export function useEffectiveWorkspacePath(): string | null {
  const [generation, setGeneration] = React.useState(cacheGeneration)
  const [path, setPath] = React.useState<string | null>(cachedFallback)

  React.useEffect(() => {
    const onBump = () => {
      setGeneration(cacheGeneration)
      // After an invalidate keep showing the previous path until the refetch
      // below answers, so the draft pill does not flash to "connecting".
      if (cachedFallback) setPath(cachedFallback)
    }
    cacheListeners.add(onBump)
    return () => {
      cacheListeners.delete(onBump)
    }
  }, [])

  React.useEffect(() => {
    let cancelled = false
    void daemonDefaultWorkspacePath().then((resolved) => {
      if (!cancelled) setPath(resolved)
    })
    return () => {
      cancelled = true
    }
  }, [generation])

  return path
}

/**
 * Workspace path for the local-daemon model-catalog fast path.
 *
 * Prefer the open session's seat folder. With no session (new-chat draft) or a
 * seat that has no folder, fall back to the daemon default — readiness and the
 * model picker still need a loopback catalog, and they must not depend on the
 * window still holding a folder after ADR-0017.
 */
export function useLocalDaemonCatalogWorkspacePath(): string {
  const sessionPath = useWorkspaceStore((s) => s.workspacePath)?.trim() || ''
  const defaultPath = useEffectiveWorkspacePath()?.trim() || ''
  return sessionPath || defaultPath
}

/**
 * Sync twin of {@link useLocalDaemonCatalogWorkspacePath} for non-React call
 * sites (send / runtime start). Uses the session seat when set, else the
 * cached daemon default.
 */
export function resolveLocalDaemonCatalogWorkspacePath(): string {
  const sessionPath = useWorkspaceStore.getState().workspacePath?.trim() || ''
  if (sessionPath) return sessionPath
  return peekEffectiveWorkspacePath()?.trim() || ''
}
