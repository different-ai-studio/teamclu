import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'

// --- Hoist mocks ---
const {
  mockSetWorkspace,
  mockSetWorkspaceBootstrapped,
  mockSetWorkspaceReady,
  mockIsTauri,
  mockExists,
  mockInvoke,
  mockListen,
  mockLoadCurrentActorId,
  mockLoadMembers,
  mockHydrateFromCache,
  mockLoadPersonal,
  mockLoadTeamForCurrentTeam,
  mockWorkspaceCapable,
} = vi.hoisted(() => ({
  mockSetWorkspace: vi.fn(),
  mockSetWorkspaceBootstrapped: vi.fn(),
  mockSetWorkspaceReady: vi.fn(),
  mockIsTauri: vi.fn(() => false),
  mockExists: vi.fn(),
  mockInvoke: vi.fn(),
  mockListen: vi.fn(),
  mockLoadCurrentActorId: vi.fn(),
  mockLoadMembers: vi.fn(),
  mockHydrateFromCache: vi.fn(),
  mockLoadPersonal: vi.fn(),
  mockLoadTeamForCurrentTeam: vi.fn(),
  mockWorkspaceCapable: { value: true },
}))

vi.mock('@/lib/utils', () => ({
  isTauri: mockIsTauri,
  openExternalUrl: vi.fn(),
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}))

vi.mock('@/lib/config/platform', () => ({
  capabilities: {
    get workspace() {
      return mockWorkspaceCapable.value
    },
  },
}))

vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: mockExists,
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: mockListen,
}))

const workspaceState = {
  workspacePath: null as string | null,
  setWorkspace: mockSetWorkspace,
  setWorkspaceBootstrapped: mockSetWorkspaceBootstrapped,
  setWorkspaceReady: mockSetWorkspaceReady,
  // useAppInit selects this runtime-readiness action.
  setDaemonHttpReady: vi.fn(),
  daemonHttpReady: false,
  workspaceBootstrapped: false,
  workspaceReady: false,
  openPanel: vi.fn(),
  closePanel: vi.fn(),
}

vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) =>
      selector(workspaceState as unknown as Record<string, unknown>),
    { getState: () => workspaceState },
  ),
}))

const teamModeState = {
  teamModeType: null as string | null,
  setState: vi.fn(),
}

vi.mock('@/stores/team-mode', () => ({
  useTeamModeStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) =>
      selector(teamModeState as unknown as Record<string, unknown>),
    {
      getState: () => teamModeState,
      setState: teamModeState.setState,
    },
  ),
}))

vi.mock('@/stores/daemon-onboarding', () => ({
  useDaemonOnboardingStore: (selector: (s: { status: string }) => unknown) =>
    selector({ status: 'ready' }),
}))

vi.mock('@/lib/daemon/daemon-local-client', () => ({
  probeDaemonHttp: vi.fn(async () => ({ ok: true, baseUrl: 'http://127.0.0.1:1' })),
  invalidateDaemonConnection: vi.fn(),
}))

vi.mock('@/stores/channels-store', () => ({
  useChannelsStore: () => ({
    autoStartEnabledGateways: vi.fn(),
    loadConfig: vi.fn().mockResolvedValue(undefined),
    stopAllAndReset: vi.fn().mockResolvedValue(undefined),
    keepAliveCheck: vi.fn().mockResolvedValue(undefined),
  }),
}))

vi.mock('@/stores/git-repos', () => ({
  useGitReposStore: () => ({
    initialize: vi.fn().mockResolvedValue(undefined),
    syncAll: vi.fn().mockResolvedValue(undefined),
  }),
}))

vi.mock('@/stores/device-identity', () => ({
  useDeviceIdentityStore: {
    getState: () => ({
      loadCurrentActorId: mockLoadCurrentActorId,
      loadMembers: mockLoadMembers,
    }),
  },
}))

vi.mock('@/stores/shortcuts', () => ({
  useShortcutsStore: {
    getState: () => ({
      hydrateFromCache: mockHydrateFromCache,
      loadPersonal: mockLoadPersonal,
      loadTeamForCurrentTeam: mockLoadTeamForCurrentTeam,
    }),
  },
}))

const currentTeamState = {
  team: null as { id: string } | null,
}

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: Object.assign(
    (selector: (s: typeof currentTeamState) => unknown) => selector(currentTeamState),
    { getState: () => currentTeamState },
  ),
}))

const uiState = {
  layoutMode: 'task' as const,
  embedMode: false,
  toggleLayoutMode: vi.fn(),
}

vi.mock('@/stores/ui', () => ({
  useUIStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector(uiState as unknown as Record<string, unknown>),
}))

vi.mock('@/stores/deps', () => ({
  useDepsStore: () => ({
    dependencies: [],
    checked: false,
    checkDependencies: vi.fn().mockResolvedValue([]),
  }),
}))



beforeEach(() => {
  vi.clearAllMocks()
  vi.useRealTimers()
  mockIsTauri.mockReturnValue(false)
  mockWorkspaceCapable.value = true
  mockExists.mockResolvedValue(true)
  mockInvoke.mockResolvedValue(null)
  mockListen.mockResolvedValue(vi.fn())
  mockLoadCurrentActorId.mockResolvedValue(undefined)
  mockLoadMembers.mockResolvedValue(undefined)
  mockHydrateFromCache.mockResolvedValue(undefined)
  mockLoadPersonal.mockResolvedValue(undefined)
  mockLoadTeamForCurrentTeam.mockResolvedValue(undefined)
  workspaceState.workspacePath = null
  workspaceState.daemonHttpReady = false
  workspaceState.workspaceBootstrapped = false
  workspaceState.workspaceReady = false
  teamModeState.teamModeType = null
  teamModeState.setState.mockClear()
  currentTeamState.team = null
  uiState.embedMode = false
  localStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useWorkspaceInit', () => {
  it('skips workspace restore on extension/web (no local workspace)', async () => {
    mockWorkspaceCapable.value = false

    const { useWorkspaceInit } = await import('@/hooks/use-workspace-init')
    const { result } = renderHook(() => useWorkspaceInit())

    await waitFor(() => {
      expect(result.current.initialWorkspaceResolved).toBe(true)
    })
    expect(mockSetWorkspace).not.toHaveBeenCalled()
  })

  // ADR-0017: the desktop owns no workspace. A path a previous version saved
  // is never read back, and there is no `~/<appName>` of its own any more.
  it('never restores a saved path or invents a default folder', async () => {
    mockIsTauri.mockReturnValue(true)
    localStorage.setItem('teamclu-workspace-path', '/Users/someone-else/TeamClu')

    const { useWorkspaceInit } = await import('@/hooks/use-workspace-init')
    const { result } = renderHook(() => useWorkspaceInit())

    await waitFor(() => {
      expect(result.current.initialWorkspaceResolved).toBe(true)
    })
    expect(mockSetWorkspace).not.toHaveBeenCalled()
    expect(mockInvoke).not.toHaveBeenCalledWith('path_is_directory', expect.anything())
  })

  it('shows no folder of its own once the daemon answers (ADR-0017)', async () => {
    mockIsTauri.mockReturnValue(true)
    workspaceState.daemonHttpReady = true

    const { useWorkspaceInit } = await import('@/hooks/use-workspace-init')
    const { result } = renderHook(() => useWorkspaceInit())

    await waitFor(() => {
      expect(result.current.initialWorkspaceResolved).toBe(true)
    })
    expect(mockInvoke).not.toHaveBeenCalledWith('ensure_daemon_default_workspace')
    expect(mockSetWorkspace).not.toHaveBeenCalled()
  })

  it('keeps a folder something else already chose for the window', async () => {
    mockIsTauri.mockReturnValue(true)
    workspaceState.daemonHttpReady = true
    workspaceState.workspacePath = '/Users/me/Project'

    const { useWorkspaceInit } = await import('@/hooks/use-workspace-init')
    const { result } = renderHook(() => useWorkspaceInit())

    await waitFor(() => {
      expect(result.current.initialWorkspaceResolved).toBe(true)
    })
    expect(mockInvoke).not.toHaveBeenCalledWith('ensure_daemon_default_workspace')
    expect(mockSetWorkspace).not.toHaveBeenCalled()
  })
})

describe('useTauriBodyClass', () => {
  it('does not add tauri class in non-Tauri environment', async () => {
    const { useTauriBodyClass } = await import('@/hooks/use-tauri-body-class')
    renderHook(() => useTauriBodyClass())
    expect(document.documentElement.classList.contains('tauri')).toBe(false)
  })
})

describe('useTeamBootstrapInit', () => {
  it('loads current node id at startup without any folder', async () => {
    mockIsTauri.mockReturnValue(true)
    workspaceState.workspacePath = null
    currentTeamState.team = { id: 'team-1' }

    const { useTeamBootstrapInit } = await import('@/hooks/use-team-bootstrap-init')
    renderHook(() => useTeamBootstrapInit())

    await waitFor(() => {
      expect(mockLoadCurrentActorId).toHaveBeenCalled()
    })
  })
})
