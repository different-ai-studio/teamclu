import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The window folder. Polluted on purpose: the binding must never read it
// (ADR-0017), whatever it holds.
const FOREIGN_FOLDER = '/Users/someone-else/TeamClu'
const AGENT_ID = 'agent-local-daemon'
const TEAM_ID = 'team-1'

vi.mock('@/lib/utils', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  isTauri: () => true,
}))
vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: { getState: () => ({ workspacePath: FOREIGN_FOLDER }) },
}))
vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: { getState: () => ({ currentMember: { id: 'member-1' } }) },
}))
vi.mock('@/lib/daemon/daemon-agent-admin', () => ({
  getLocalDaemonActorId: async () => AGENT_ID,
}))

const h = vi.hoisted(() => ({
  listDaemonWorkspaces: vi.fn(),
  loadAgentWorkspaceLookups: vi.fn(),
  resolveCloudWorkspaceIdForLocalPath: vi.fn(),
  runtimeStartWorkspaceArgs: vi.fn(),
  ensureDaemonDefaultWorkspace: vi.fn(),
}))
const {
  listDaemonWorkspaces,
  loadAgentWorkspaceLookups,
  resolveCloudWorkspaceIdForLocalPath,
  ensureDaemonDefaultWorkspace,
} = h

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({ workspaces: { listDaemonWorkspaces: h.listDaemonWorkspaces } }),
}))
vi.mock('@/lib/teamclu/resolve-runtime-start-workspace', () => ({
  loadAgentWorkspaceLookups: h.loadAgentWorkspaceLookups,
  resolveCloudWorkspaceIdForLocalPath: h.resolveCloudWorkspaceIdForLocalPath,
  runtimeStartWorkspaceArgs: h.runtimeStartWorkspaceArgs,
}))
vi.mock('@/lib/daemon/local-daemon-workspaces', () => ({
  ensureDaemonDefaultWorkspace: h.ensureDaemonDefaultWorkspace,
}))

import {
  prefetchLocalDaemonWorkspaceBinding,
  resetWorkspaceBindingPrefetchForTests,
  resolveLocalDaemonWorkspaceBinding,
} from '@/lib/session/session-create'

describe('resolveLocalDaemonWorkspaceBinding', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetWorkspaceBindingPrefetchForTests()
    listDaemonWorkspaces.mockResolvedValue([])
    loadAgentWorkspaceLookups.mockResolvedValue(new Map())
    resolveCloudWorkspaceIdForLocalPath.mockResolvedValue('')
    ensureDaemonDefaultWorkspace.mockResolvedValue(null)
  })

  it("uses the agent's default workspace instead of the window folder", async () => {
    loadAgentWorkspaceLookups.mockResolvedValue(
      new Map([[AGENT_ID, { defaultWorkspaceId: 'ws-default' }]]),
    )
    listDaemonWorkspaces.mockResolvedValue([
      { id: 'ws-default', agent_id: AGENT_ID, path: '/Users/me/Work', archived: false },
    ])

    const bound = await resolveLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])

    expect(bound).toEqual({ agentId: AGENT_ID, workspaceId: 'ws-default', path: '/Users/me/Work' })
    // The folder must not even be consulted: resolving it matches on the path
    // string alone and would hand back another machine's workspace row.
    expect(resolveCloudWorkspaceIdForLocalPath).not.toHaveBeenCalled()
  })

  it('falls back to the owned workspace when no default is configured', async () => {
    loadAgentWorkspaceLookups.mockResolvedValue(
      new Map([[AGENT_ID, { ownedWorkspaceId: 'ws-owned' }]]),
    )
    listDaemonWorkspaces.mockResolvedValue([
      { id: 'ws-owned', agent_id: AGENT_ID, path: '/Users/me/Owned', archived: false },
    ])

    const bound = await resolveLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])

    expect(bound?.workspaceId).toBe('ws-owned')
    expect(bound?.path).toBe('/Users/me/Owned')
  })

  it('ignores a workspace row that carries no path', async () => {
    // An app's workspace row starts without one. Seating a local runtime on it
    // leaves the daemon with nothing to resolve.
    loadAgentWorkspaceLookups.mockResolvedValue(
      new Map([[AGENT_ID, { defaultWorkspaceId: 'ws-pathless' }]]),
    )
    listDaemonWorkspaces.mockResolvedValue([
      { id: 'ws-pathless', agent_id: AGENT_ID, path: null, archived: false },
    ])

    const bound = await resolveLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])

    expect(bound).toBeNull()
    expect(resolveCloudWorkspaceIdForLocalPath).not.toHaveBeenCalled()
  })

  it('ignores an archived workspace row', async () => {
    loadAgentWorkspaceLookups.mockResolvedValue(
      new Map([[AGENT_ID, { defaultWorkspaceId: 'ws-archived' }]]),
    )
    listDaemonWorkspaces.mockResolvedValue([
      { id: 'ws-archived', agent_id: AGENT_ID, path: '/Users/me/Old', archived: true },
    ])

    const bound = await resolveLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])

    expect(bound).toBeNull()
  })

  it('asks the daemon for its default when the agent has no workspace, never the window folder', async () => {
    // First lookup: nothing. The daemon then creates and registers its default
    // and makes it the agent's, so the second lookup finds it.
    loadAgentWorkspaceLookups
      .mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(new Map([[AGENT_ID, { defaultWorkspaceId: 'ws-daemon' }]]))
    ensureDaemonDefaultWorkspace.mockResolvedValue({ path: '/Users/me/TeamClu', isDefault: true })
    listDaemonWorkspaces.mockResolvedValue([
      { id: 'ws-daemon', agent_id: AGENT_ID, path: '/Users/me/TeamClu', archived: false },
    ])

    const bound = await resolveLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])

    expect(bound).toEqual({ agentId: AGENT_ID, workspaceId: 'ws-daemon', path: '/Users/me/TeamClu' })
    expect(resolveCloudWorkspaceIdForLocalPath).not.toHaveBeenCalled()
  })

  it('returns null when the local daemon is not a participant', async () => {
    const bound = await resolveLocalDaemonWorkspaceBinding(TEAM_ID, ['some-other-agent'])
    expect(bound).toBeNull()
    expect(loadAgentWorkspaceLookups).not.toHaveBeenCalled()
  })

  describe('prefetch', () => {
    // Two lookups in flight at once both lazy-import the daemon module; load it
    // first so the mocked import resolves the same way for both.
    beforeAll(async () => {
      await import('@/lib/daemon/daemon-agent-admin')
    })

    const seatDefault = () => {
      loadAgentWorkspaceLookups.mockResolvedValue(
        new Map([[AGENT_ID, { defaultWorkspaceId: 'ws-default' }]]),
      )
      listDaemonWorkspaces.mockResolvedValue([
        { id: 'ws-default', agent_id: AGENT_ID, path: '/Users/me/Work', archived: false },
      ])
    }

    // The lookup runs while the user types, so Enter does not wait ~0.4 s for
    // a daemon call and two Cloud API reads in series.
    it('serves the first send from the prefetch without looking up again', async () => {
      seatDefault()
      prefetchLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])

      const bound = await resolveLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])

      expect(bound?.workspaceId).toBe('ws-default')
      expect(loadAgentWorkspaceLookups).toHaveBeenCalledTimes(1)
    })

    it('is used once: the next send looks up fresh', async () => {
      seatDefault()
      prefetchLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])
      await resolveLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])
      await resolveLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])
      expect(loadAgentWorkspaceLookups).toHaveBeenCalledTimes(2)
    })

    // A prefetch that ran before the daemon answered found nothing. Using that
    // would create a session with no workspace seat.
    it('looks again when the prefetch found nothing', async () => {
      prefetchLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])
      seatDefault()

      const bound = await resolveLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])

      expect(bound?.workspaceId).toBe('ws-default')
    })

    it('does not serve a prefetch made for other agents', async () => {
      seatDefault()
      prefetchLocalDaemonWorkspaceBinding(TEAM_ID, ['someone-else'])
      await new Promise((resolve) => setTimeout(resolve, 0))

      const bound = await resolveLocalDaemonWorkspaceBinding(TEAM_ID, [AGENT_ID])

      expect(bound?.workspaceId).toBe('ws-default')
    })
  })
})
