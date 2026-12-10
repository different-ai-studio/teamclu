import { beforeEach, describe, expect, it, vi } from 'vitest'

const workspaceState = vi.hoisted(() => ({ path: null as string | null }))
vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: Object.assign(
    (selector: (s: { workspacePath: string | null }) => unknown) =>
      selector({ workspacePath: workspaceState.path }),
    { getState: () => ({ workspacePath: workspaceState.path }) },
  ),
}))

const listLocalDaemonWorkspaces = vi.hoisted(() => vi.fn())
vi.mock('@/lib/daemon/local-daemon-workspaces', () => ({
  listLocalDaemonWorkspaces: () => listLocalDaemonWorkspaces(),
  defaultLocalDaemonWorkspacePath: (rows: Array<{ path: string; isDefault: boolean }>) =>
    rows.find((r) => r.isDefault)?.path ?? null,
}))

import { renderHook, waitFor } from '@testing-library/react'
import {
  effectiveWorkspacePath,
  invalidateEffectiveWorkspacePath,
  peekEffectiveWorkspacePath,
  rememberEffectiveWorkspacePath,
  resolveLocalDaemonCatalogWorkspacePath,
  useLocalDaemonCatalogWorkspacePath,
} from '@/lib/workspace/effective-workspace'

const DEFAULT_WS = '/Users/x/.amuxd/teams/team-1/workspace'

describe('effectiveWorkspacePath', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    invalidateEffectiveWorkspacePath()
    workspaceState.path = null
    listLocalDaemonWorkspaces.mockResolvedValue([
      { path: '/projects/other', isDefault: false },
      { path: DEFAULT_WS, isDefault: true },
    ])
  })

  it('ignores the folder the window shows (ADR-0017)', async () => {
    workspaceState.path = '/projects/mine'

    await expect(effectiveWorkspacePath()).resolves.toBe(DEFAULT_WS)
  })

  /**
   * The daemon runs in its own default workspace whenever nothing else is
   * picked — gateway sessions and global cron jobs already land there. So this
   * resolves to the config those runs actually read, instead of the panel
   * simply dying with no folder open.
   */
  it('falls back to the daemon default workspace', async () => {
    await expect(effectiveWorkspacePath()).resolves.toBe(DEFAULT_WS)
  })

  it('caches the fallback, and forgets it on invalidate', async () => {
    await effectiveWorkspacePath()
    await effectiveWorkspacePath()
    expect(listLocalDaemonWorkspaces).toHaveBeenCalledTimes(1)

    invalidateEffectiveWorkspacePath()
    await effectiveWorkspacePath()
    expect(listLocalDaemonWorkspaces).toHaveBeenCalledTimes(2)
  })

  it('coalesces concurrent resolution', async () => {
    await Promise.all([effectiveWorkspacePath(), effectiveWorkspacePath()])
    expect(listLocalDaemonWorkspaces).toHaveBeenCalledTimes(1)
  })

  it('reports null when the daemon has no default workspace', async () => {
    listLocalDaemonWorkspaces.mockResolvedValue([])
    await expect(effectiveWorkspacePath()).resolves.toBeNull()
  })

  it('survives a daemon that cannot be reached', async () => {
    listLocalDaemonWorkspaces.mockRejectedValue(new Error('daemon HTTP unavailable'))
    await expect(effectiveWorkspacePath()).resolves.toBeNull()
  })
})

describe('useLocalDaemonCatalogWorkspacePath', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    invalidateEffectiveWorkspacePath()
    workspaceState.path = null
    listLocalDaemonWorkspaces.mockResolvedValue([
      { path: '/projects/other', isDefault: false },
      { path: DEFAULT_WS, isDefault: true },
    ])
  })

  it('prefers the open session seat folder', async () => {
    workspaceState.path = '/projects/mine'
    const { result } = renderHook(() => useLocalDaemonCatalogWorkspacePath())
    expect(result.current).toBe('/projects/mine')
  })

  it('falls back to the daemon default when the window has no folder (draft)', async () => {
    const { result } = renderHook(() => useLocalDaemonCatalogWorkspacePath())
    await waitFor(() => {
      expect(result.current).toBe(DEFAULT_WS)
    })
  })
})

describe('rememberEffectiveWorkspacePath', () => {
  beforeEach(() => {
    invalidateEffectiveWorkspacePath()
    workspaceState.path = null
  })

  it('seeds the sync catalog path used by send/runtime start', () => {
    rememberEffectiveWorkspacePath('/Users/me/new-default')
    expect(peekEffectiveWorkspacePath()).toBe('/Users/me/new-default')
    expect(resolveLocalDaemonCatalogWorkspacePath()).toBe('/Users/me/new-default')
  })

  it('lets the open session seat still win over the seeded default', () => {
    rememberEffectiveWorkspacePath('/Users/me/new-default')
    workspaceState.path = '/projects/mine'
    expect(resolveLocalDaemonCatalogWorkspacePath()).toBe('/projects/mine')
  })
})

describe('cache races', () => {
  beforeEach(() => {
    invalidateEffectiveWorkspacePath()
    workspaceState.path = null
  })

  it('does not let a lookup started before remember overwrite the new default', async () => {
    let resolveRows: (rows: Array<{ path: string; isDefault: boolean }>) => void = () => {}
    listLocalDaemonWorkspaces.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRows = resolve
      }),
    )
    const stale = effectiveWorkspacePath()
    rememberEffectiveWorkspacePath('/Users/me/new-default')
    resolveRows([{ path: '/Users/me/old-default', isDefault: true }])
    await expect(stale).resolves.toBe('/Users/me/new-default')
    expect(peekEffectiveWorkspacePath()).toBe('/Users/me/new-default')
  })
})
