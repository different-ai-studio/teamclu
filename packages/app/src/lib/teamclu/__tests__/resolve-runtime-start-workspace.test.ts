import { describe, it, expect, vi, beforeEach } from 'vitest'

const backendMocks = vi.hoisted(() => ({
  listDaemonWorkspaces: vi.fn().mockResolvedValue([]),
  createDaemonWorkspace: vi.fn(),
  listActorDirectoryByIds: vi.fn().mockResolvedValue([]),
  getSessionParticipants: vi.fn().mockResolvedValue([]),
}))

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    workspaces: {
      listDaemonWorkspaces: backendMocks.listDaemonWorkspaces,
      createDaemonWorkspace: backendMocks.createDaemonWorkspace,
    },
    runtime: {
      fetchLatestRuntimeForSession: vi.fn(),
    },
    actors: {
      listActorDirectoryByIds: backendMocks.listActorDirectoryByIds,
    },
    sessions: {
      getSessionParticipants: backendMocks.getSessionParticipants,
    },
  }),
}))

import {
  resolveAgentRuntimeWorkspaceId,
  resolveCloudWorkspaceIdForLocalPath,
  resolveSessionWorkspaceHintForRuntimeStart,
  runtimeStartWorkspaceArgs,
} from '@/lib/teamclu/resolve-runtime-start-workspace'
import { useAgentDefaultWorkspaceStore } from '@/stores/agent-default-workspace-store'

describe('resolveAgentRuntimeWorkspaceId', () => {
  it('prefers caller hint over session runtime and defaults', () => {
    expect(
      resolveAgentRuntimeWorkspaceId({
        callerWorkspaceId: 'ws-caller',
        sessionWorkspaceId: 'ws-session',
        defaultWorkspaceId: 'ws-default',
        ownedWorkspaceId: 'ws-owned',
      }),
    ).toBe('ws-caller')
  })

  it('prefers this-session runtime workspace over defaults', () => {
    expect(
      resolveAgentRuntimeWorkspaceId({
        sessionWorkspaceId: 'ws-session',
        defaultWorkspaceId: 'ws-default',
        ownedWorkspaceId: 'ws-owned',
      }),
    ).toBe('ws-session')
  })

  it('falls back to default_workspace_id then agent-bound workspace', () => {
    expect(
      resolveAgentRuntimeWorkspaceId({
        defaultWorkspaceId: 'ws-default',
        ownedWorkspaceId: 'ws-owned',
      }),
    ).toBe('ws-default')

    expect(
      resolveAgentRuntimeWorkspaceId({
        ownedWorkspaceId: 'ws-owned',
      }),
    ).toBe('ws-owned')
  })

  it('returns empty when no cloud workspace is known', () => {
    expect(resolveAgentRuntimeWorkspaceId({})).toBe('')
  })
})

describe('runtimeStartWorkspaceArgs', () => {
  it('sends no worktree by default', () => {
    expect(runtimeStartWorkspaceArgs('uuid-ws')).toEqual({
      workspaceId: 'uuid-ws',
      worktree: '',
    })
  })

  it('passes a local worktree through for the daemon on this machine', () => {
    // An app's cloud workspace row has no path, so without this the daemon
    // spawns in the onboarded default workspace instead of the app checkout.
    expect(runtimeStartWorkspaceArgs('uuid-ws', '/Users/me/.amuxd/apps/app-1')).toEqual({
      workspaceId: 'uuid-ws',
      worktree: '/Users/me/.amuxd/apps/app-1',
    })
  })

  it('trims and tolerates a blank worktree', () => {
    expect(runtimeStartWorkspaceArgs('uuid-ws', '   ').worktree).toBe('')
    expect(runtimeStartWorkspaceArgs('uuid-ws', ' /tmp/ws ').worktree).toBe('/tmp/ws')
  })
})

describe('resolveCloudWorkspaceIdForLocalPath', () => {
  beforeEach(() => {
    backendMocks.listDaemonWorkspaces.mockReset()
    backendMocks.listDaemonWorkspaces.mockResolvedValue([])
  })

  it('matches cloud workspace when API returns legacy slug field', async () => {
    backendMocks.listDaemonWorkspaces.mockResolvedValue([
      {
        id: 'ws-cloud',
        team_id: 'team-1',
        agent_id: 'agent-1',
        name: 'Main',
        path: '/Users/me/TeamClu',
        archived: false,
        created_at: '',
        updated_at: '',
      },
    ])

    await expect(
      resolveCloudWorkspaceIdForLocalPath('team-1', '~/TeamClu', { agentActorId: 'agent-1' }),
    ).resolves.toBe('ws-cloud')
  })

  it('ignores teammate workspaces that share the same folder name', async () => {
    backendMocks.listDaemonWorkspaces.mockResolvedValue([
      {
        id: 'ws-teammate',
        team_id: 'team-1',
        agent_id: 'agent-a',
        name: 'TeamClu',
        path: '/Users/matt.chow/TeamClu',
        archived: false,
        created_at: '',
        updated_at: '',
      },
      {
        id: 'ws-local',
        team_id: 'team-1',
        agent_id: 'agent-b',
        name: 'TeamClu',
        path: '/Users/me/TeamClu',
        archived: false,
        created_at: '',
        updated_at: '',
      },
    ])

    await expect(
      resolveCloudWorkspaceIdForLocalPath('team-1', '~/TeamClu', { agentActorId: 'agent-b' }),
    ).resolves.toBe('ws-local')
  })
})

describe('resolveSessionWorkspaceHintForRuntimeStart', () => {
  beforeEach(() => {
    backendMocks.listDaemonWorkspaces.mockReset()
    backendMocks.listDaemonWorkspaces.mockResolvedValue([])
  })

  it('ignores the window folder: a path is not a hint (ADR-0017)', async () => {
    backendMocks.listDaemonWorkspaces.mockResolvedValue([
      {
        id: 'ws-accounting',
        team_id: 'team-1',
        agent_id: 'agent-1',
        name: 'accounting-scripts',
        path: '/Users/me/accounting-scripts',
        archived: false,
        created_at: '',
        updated_at: '',
      },
      {
        id: 'ws-copilot',
        team_id: 'team-1',
        agent_id: 'agent-1',
        name: 'copilot-ws-v2',
        path: '/Users/me/copilot-ws-v2',
        archived: false,
        created_at: '',
        updated_at: '',
      },
    ])

    await expect(
      resolveSessionWorkspaceHintForRuntimeStart({
        teamId: 'team-1',
        // @ts-expect-error the window folder is no longer an input
        localWorkspacePath: '/Users/me/copilot-ws-v2',
        agentActorIds: ['agent-1'],
        localDaemonActorId: 'agent-1',
      }),
    ).resolves.not.toBe('ws-copilot')
  })

  it('does not fall back to the remembered default for an existing session', async () => {
    useAgentDefaultWorkspaceStore.getState().clear()
    useAgentDefaultWorkspaceStore.getState().remember('agent-1', 'ws-remembered')

    await expect(
      resolveSessionWorkspaceHintForRuntimeStart({
        teamId: 'team-1',
        localWorkspacePath: '/Users/me/brand-new-folder',
        sessionId: 'sess-new',
        agentActorIds: ['agent-1'],
        localDaemonActorId: 'agent-1',
      }),
    ).resolves.toBe('')
  })

  it('resolves bound workspace directly from session participants without fetching directory or daemon workspaces', async () => {
    backendMocks.listActorDirectoryByIds.mockClear()
    backendMocks.listDaemonWorkspaces.mockClear()
    backendMocks.getSessionParticipants.mockResolvedValueOnce([
      { session_id: 'sess-bound', actor_id: 'agent-1', workspaceId: 'ws-bound-1' },
    ])

    await expect(
      resolveSessionWorkspaceHintForRuntimeStart({
        teamId: 'team-1',
        sessionId: 'sess-bound',
        agentActorIds: ['agent-1'],
        localDaemonActorId: 'agent-1',
      }),
    ).resolves.toBe('ws-bound-1')

    expect(backendMocks.getSessionParticipants).toHaveBeenCalledWith('sess-bound')
    expect(backendMocks.listActorDirectoryByIds).not.toHaveBeenCalled()
    expect(backendMocks.listDaemonWorkspaces).not.toHaveBeenCalled()
  })
})

