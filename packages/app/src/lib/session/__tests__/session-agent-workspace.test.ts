import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  setParticipantWorkspace: vi.fn(),
  getSessionParticipants: vi.fn(),
  listWorkspacesByIds: vi.fn(),
  resolveCloudWorkspaceIdForLocalPath: vi.fn(),
  createDaemonWorkspace: vi.fn(),
  upsertSessionWorkspacesBatch: vi.fn(),
  invalidateViewerWorkspaceContext: vi.fn(),
  switchToSessionWorkspaceIfNeeded: vi.fn(),
  resolveSessionWorkspacePath: vi.fn(),
  ensureAgentRuntimesForSession: vi.fn(),
  ensureDaemonDefaultWorkspace: vi.fn(),
  getLocalDaemonActorId: vi.fn(),
  currentSessionId: 'sess-1' as string | null,
  workspacePath: null as string | null,
}))

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    sessionMembers: { setParticipantWorkspace: mocks.setParticipantWorkspace },
    sessions: { getSessionParticipants: mocks.getSessionParticipants },
    workspaces: { listWorkspacesByIds: mocks.listWorkspacesByIds },
  }),
}))

vi.mock('@/lib/daemon/daemon-workspaces', () => ({
  createDaemonWorkspace: mocks.createDaemonWorkspace,
}))

vi.mock('@/lib/teamclu/resolve-runtime-start-workspace', () => ({
  resolveCloudWorkspaceIdForLocalPath: mocks.resolveCloudWorkspaceIdForLocalPath,
}))

vi.mock('@/lib/cache/local-cache', () => ({
  upsertSessionWorkspacesBatch: mocks.upsertSessionWorkspacesBatch,
}))

vi.mock('@/lib/session/session-viewer-workspace', () => ({
  invalidateViewerWorkspaceContext: mocks.invalidateViewerWorkspaceContext,
}))

vi.mock('@/lib/session/session-by-workspace', () => ({
  switchToSessionWorkspaceIfNeeded: mocks.switchToSessionWorkspaceIfNeeded,
  resolveSessionWorkspacePath: mocks.resolveSessionWorkspacePath,
}))

vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: { getState: () => ({ workspacePath: mocks.workspacePath }) },
}))

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: {
    getState: () => ({ team: { id: 'team-1' }, currentMember: { id: 'member-1' } }),
  },
}))

vi.mock('@/lib/daemon/daemon-agent-admin', () => ({
  getLocalDaemonActorId: (...args: unknown[]) => mocks.getLocalDaemonActorId(...args),
}))

vi.mock('@/lib/daemon/local-daemon-workspaces', () => ({
  ensureDaemonDefaultWorkspace: (...args: unknown[]) => mocks.ensureDaemonDefaultWorkspace(...args),
}))

vi.mock('@/lib/teamclu/ensure-agent-runtime', () => ({
  ensureAgentRuntimesForSession: mocks.ensureAgentRuntimesForSession,
}))

vi.mock('@/stores/session-selection-store', () => ({
  useSessionSelectionStore: {
    getState: () => ({ currentSessionId: mocks.currentSessionId }),
  },
}))

import {
  adoptDefaultSessionWorkspace,
  bindSessionAgentWorkspace,
  ensureAgentWorkspaceForPath,
  localSeatNeedsWorkspace,
} from '../session-agent-workspace'
import { sessionWorkspaceRebindRevision } from '../session-workspace-rebind'

function workspaceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ws-1',
    teamId: 'team-1',
    agentId: 'agent-local',
    createdByMemberId: 'member-1',
    name: 'project',
    path: '/Users/me/project',
    archived: false,
    createdAt: '2026-09-01T00:00:00Z',
    updatedAt: '2026-09-01T00:00:00Z',
    ...overrides,
  }
}

describe('localSeatNeedsWorkspace', () => {
  const args = { teamId: 'team-1', sessionId: 'sess-1', agentId: 'agent-local' }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('is true for a seat with no workspace', async () => {
    mocks.getSessionParticipants.mockResolvedValue([
      { session_id: 'sess-1', actor_id: 'agent-local', workspaceId: null },
    ])
    await expect(localSeatNeedsWorkspace(args)).resolves.toBe(true)
    expect(mocks.listWorkspacesByIds).not.toHaveBeenCalled()
  })

  it('is false for a seat on a live workspace, even one this machine could not map', async () => {
    mocks.getSessionParticipants.mockResolvedValue([
      { session_id: 'sess-1', actor_id: 'agent-local', workspaceId: 'ws-1' },
    ])
    mocks.listWorkspacesByIds.mockResolvedValue([
      { id: 'ws-1', name: 'project', path: '/Users/me/project', agentId: 'agent-local', archived: false },
    ])
    await expect(localSeatNeedsWorkspace(args)).resolves.toBe(false)
    expect(mocks.listWorkspacesByIds).toHaveBeenCalledWith('team-1', ['ws-1'])
  })

  it.each([
    ['archived', [{ id: 'ws-1', name: 'p', path: '/Users/me/p', agentId: 'agent-local', archived: true }]],
    ['without a directory', [{ id: 'ws-1', name: 'p', path: null }]],
    ['gone', []],
  ])('is true for a seat on a workspace that is %s', async (_label, rows) => {
    mocks.getSessionParticipants.mockResolvedValue([
      { session_id: 'sess-1', actor_id: 'agent-local', workspaceId: 'ws-1' },
    ])
    mocks.listWorkspacesByIds.mockResolvedValue(rows)
    await expect(localSeatNeedsWorkspace(args)).resolves.toBe(true)
  })

  it('is false when the agent has no seat in the session', async () => {
    mocks.getSessionParticipants.mockResolvedValue([
      { session_id: 'sess-1', actor_id: 'member-1', workspaceId: null },
    ])
    await expect(localSeatNeedsWorkspace(args)).resolves.toBe(false)
  })

  it('throws rather than guess when the roster cannot be read', async () => {
    mocks.getSessionParticipants.mockRejectedValue(new Error('502'))
    await expect(localSeatNeedsWorkspace(args)).rejects.toThrow('502')
  })
})

describe('ensureAgentWorkspaceForPath', () => {
  const args = { teamId: 'team-1', agentId: 'agent-local', memberId: 'member-1', path: '/Users/me/project' }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('reuses the team\'s live workspace for the folder instead of registering it again', async () => {
    mocks.resolveCloudWorkspaceIdForLocalPath.mockResolvedValue('ws-live')
    await expect(ensureAgentWorkspaceForPath(args)).resolves.toEqual({
      id: 'ws-live',
      path: '/Users/me/project',
    })
    expect(mocks.resolveCloudWorkspaceIdForLocalPath).toHaveBeenCalledWith('team-1', '/Users/me/project', {
      agentActorId: 'agent-local',
    })
    // Posting the folder again would rename that row and claim its creator.
    expect(mocks.createDaemonWorkspace).not.toHaveBeenCalled()
  })

  it('registers a folder that is not a workspace yet, named after it', async () => {
    mocks.resolveCloudWorkspaceIdForLocalPath.mockResolvedValue(null)
    mocks.createDaemonWorkspace.mockResolvedValue(workspaceRow({ id: 'ws-new', name: 'blog', path: '/Users/me/blog' }))
    await expect(ensureAgentWorkspaceForPath({ ...args, path: '/Users/me/blog' })).resolves.toEqual({
      id: 'ws-new',
      path: '/Users/me/blog',
    })
    expect(mocks.createDaemonWorkspace).toHaveBeenCalledWith({
      teamId: 'team-1',
      agentId: 'agent-local',
      createdByMemberId: 'member-1',
      name: 'blog',
      path: '/Users/me/blog',
    })
  })

  // Machines whose folders share a path share one row; the seat takes it.
  it('accepts the row another agent holds when registering hands that back', async () => {
    mocks.resolveCloudWorkspaceIdForLocalPath.mockResolvedValue(null)
    mocks.createDaemonWorkspace.mockResolvedValue(workspaceRow({ id: 'ws-shared', agentId: 'agent-other' }))
    await expect(ensureAgentWorkspaceForPath(args)).resolves.toEqual({
      id: 'ws-shared',
      path: '/Users/me/project',
    })
  })
})

describe('bindSessionAgentWorkspace', () => {
  const args = {
    teamId: 'team-1',
    sessionId: 'sess-1',
    agentId: 'agent-local',
    viewerMemberId: 'member-1',
    workspace: { id: 'ws-1', path: '/Users/me/project' },
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.currentSessionId = 'sess-1'
    mocks.setParticipantWorkspace.mockResolvedValue(undefined)
    mocks.upsertSessionWorkspacesBatch.mockResolvedValue(undefined)
    mocks.switchToSessionWorkspaceIfNeeded.mockResolvedValue(undefined)
    mocks.ensureAgentRuntimesForSession.mockResolvedValue(undefined)
  })

  it('moves the seat, then the local binding, the pane, the window and the runtime after it', async () => {
    const before = sessionWorkspaceRebindRevision('sess-1')
    await bindSessionAgentWorkspace(args)

    expect(mocks.setParticipantWorkspace).toHaveBeenCalledWith('sess-1', 'agent-local', 'ws-1')
    expect(mocks.upsertSessionWorkspacesBatch).toHaveBeenCalledWith([
      expect.objectContaining({
        sessionId: 'sess-1',
        teamId: 'team-1',
        viewerMemberId: 'member-1',
        agentId: 'agent-local',
        workspaceId: 'ws-1',
        workspacePath: '/Users/me/project',
      }),
    ])
    expect(mocks.invalidateViewerWorkspaceContext).toHaveBeenCalledWith('team-1')
    expect(sessionWorkspaceRebindRevision('sess-1')).toBe(before + 1)
    expect(mocks.switchToSessionWorkspaceIfNeeded).toHaveBeenCalledWith('team-1', 'sess-1')
    expect(mocks.ensureAgentRuntimesForSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-1',
        teamId: 'team-1',
        agentActorIds: ['agent-local'],
        workspaceIdHint: 'ws-1',
        afterInFlight: true,
      }),
    )
  })

  it('leaves everything alone when the seat could not be written', async () => {
    mocks.setParticipantWorkspace.mockRejectedValue(new Error('403 forbidden'))
    const before = sessionWorkspaceRebindRevision('sess-1')
    await expect(bindSessionAgentWorkspace(args)).rejects.toThrow('403 forbidden')

    expect(mocks.upsertSessionWorkspacesBatch).not.toHaveBeenCalled()
    expect(sessionWorkspaceRebindRevision('sess-1')).toBe(before)
    expect(mocks.switchToSessionWorkspaceIfNeeded).not.toHaveBeenCalled()
    expect(mocks.ensureAgentRuntimesForSession).not.toHaveBeenCalled()
  })

  it('does not move the window once the user has left the session', async () => {
    mocks.currentSessionId = 'sess-elsewhere'
    await bindSessionAgentWorkspace(args)
    expect(mocks.switchToSessionWorkspaceIfNeeded).not.toHaveBeenCalled()
    expect(mocks.ensureAgentRuntimesForSession).toHaveBeenCalled()
  })

  it('still succeeds when only the local binding write fails', async () => {
    mocks.upsertSessionWorkspacesBatch.mockRejectedValue(new Error('libsql busy'))
    await expect(bindSessionAgentWorkspace(args)).resolves.toBeUndefined()
    expect(mocks.ensureAgentRuntimesForSession).toHaveBeenCalled()
  })
})

describe('adoptDefaultSessionWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.currentSessionId = 'sess-1'
    mocks.workspacePath = null
    mocks.resolveSessionWorkspacePath.mockResolvedValue(null)
    mocks.getLocalDaemonActorId.mockResolvedValue('agent-local')
    mocks.setParticipantWorkspace.mockResolvedValue(undefined)
    mocks.upsertSessionWorkspacesBatch.mockResolvedValue(undefined)
    mocks.switchToSessionWorkspaceIfNeeded.mockResolvedValue(undefined)
    mocks.ensureAgentRuntimesForSession.mockResolvedValue(undefined)
    mocks.ensureDaemonDefaultWorkspace.mockResolvedValue({
      workspaceId: 'ws-default',
      path: '/Users/me/TeamClu',
      displayName: 'TeamClu',
      isDefault: true,
    })
    mocks.getSessionParticipants.mockResolvedValue([
      { session_id: 'sess-1', actor_id: 'agent-local', workspaceId: null },
    ])
  })

  it('keeps the folder the window already has', async () => {
    mocks.workspacePath = '/Users/me/already'
    await expect(adoptDefaultSessionWorkspace()).resolves.toBe('/Users/me/already')
    expect(mocks.ensureDaemonDefaultWorkspace).not.toHaveBeenCalled()
    expect(mocks.setParticipantWorkspace).not.toHaveBeenCalled()
  })

  it('switches to the session folder instead of rebinding it', async () => {
    mocks.resolveSessionWorkspacePath.mockResolvedValue('/Users/me/Work')
    await expect(adoptDefaultSessionWorkspace()).resolves.toBe('/Users/me/Work')
    expect(mocks.switchToSessionWorkspaceIfNeeded).toHaveBeenCalledWith('team-1', 'sess-1')
    expect(mocks.ensureDaemonDefaultWorkspace).not.toHaveBeenCalled()
    expect(mocks.setParticipantWorkspace).not.toHaveBeenCalled()
  })

  it('seats the local agent on the daemon default when the session has no folder', async () => {
    await expect(adoptDefaultSessionWorkspace()).resolves.toBe('/Users/me/TeamClu')
    expect(mocks.ensureDaemonDefaultWorkspace).toHaveBeenCalledTimes(1)
    expect(mocks.setParticipantWorkspace).toHaveBeenCalledWith('sess-1', 'agent-local', 'ws-default')
    expect(mocks.switchToSessionWorkspaceIfNeeded).toHaveBeenCalledWith('team-1', 'sess-1')
  })

  it('does not overwrite a seat that already has a workspace', async () => {
    mocks.getSessionParticipants.mockResolvedValue([
      { session_id: 'sess-1', actor_id: 'agent-local', workspaceId: 'ws-remote' },
    ])
    mocks.listWorkspacesByIds.mockResolvedValue([
      { id: 'ws-remote', name: 'theirs', path: '/Users/them/project', agentId: 'agent-local', archived: false },
    ])
    await expect(adoptDefaultSessionWorkspace()).resolves.toBeNull()
    expect(mocks.ensureDaemonDefaultWorkspace).not.toHaveBeenCalled()
    expect(mocks.setParticipantWorkspace).not.toHaveBeenCalled()
  })
})
