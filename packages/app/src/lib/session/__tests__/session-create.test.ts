import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AgentType } from '@/lib/proto/amux_pb'
import {
  resetSessionPermissionModesForTests,
  setSessionPermissionMode,
} from '@/lib/session/session-permission-mode'

const mockRuntimeStart = vi.fn().mockResolvedValue({
  accepted: true,
  runtimeId: 'rt-1',
  sessionId: 'sess-1',
  rejectedReason: '',
})
const mockSetModel = vi.fn().mockResolvedValue({})

const backendMocks = vi.hoisted(() => ({
  createSessionShell: vi.fn(),
  insertOutgoingMessage: vi.fn(),
  getSessionParticipants: vi.fn(),
  listAgentDefaults: vi.fn(),
  listActorDirectoryByIds: vi.fn(),
  listDaemonWorkspaces: vi.fn(),
  createDaemonWorkspace: vi.fn(),
}))

const workspaceStoreMocks = vi.hoisted(() => ({
  workspacePath: '',
}))

const daemonAdminMocks = vi.hoisted(() => ({
  getLocalDaemonActorId: vi.fn().mockResolvedValue(null),
}))

const localCacheMocks = vi.hoisted(() => ({
  upsertSessionsBatch: vi.fn().mockResolvedValue(undefined),
  upsertSessionParticipantsBatch: vi.fn().mockResolvedValue(undefined),
  upsertSessionWorkspacesBatch: vi.fn().mockResolvedValue(undefined),
}))

const currentTeamMocks = vi.hoisted(() => ({
  currentMember: { id: 'member-1' } as { id: string } | null,
}))

vi.mock('@/lib/utils', () => ({
  isTauri: () => true,
}))

vi.mock('@/lib/daemon/daemon-agent-admin', () => ({
  getLocalDaemonActorId: (...args: unknown[]) => daemonAdminMocks.getLocalDaemonActorId(...args),
}))

vi.mock('@/lib/daemon/teamclu-rpc', () => ({
  runtimeStart: (...args: unknown[]) => mockRuntimeStart(...args),
  setModel: (...args: unknown[]) => mockSetModel(...args),
}))

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    sessions: {
      getSession: async (id: string, team_id: string) => ({ id, team_id, app_id: null }),
      createSessionShell: backendMocks.createSessionShell,
      getSessionParticipants: backendMocks.getSessionParticipants,
    },
    messages: {
      insertOutgoingMessage: backendMocks.insertOutgoingMessage,
    },
    runtime: {
      listAgentDefaults: backendMocks.listAgentDefaults,
    },
    actors: {
      listActorDirectoryByIds: backendMocks.listActorDirectoryByIds,
    },
    workspaces: {
      listDaemonWorkspaces: backendMocks.listDaemonWorkspaces,
      createDaemonWorkspace: backendMocks.createDaemonWorkspace,
    },
  }),
}))

vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: {
    getState: () => ({ workspacePath: workspaceStoreMocks.workspacePath }),
  },
}))

vi.mock('@/lib/actor/current-actor', () => ({
  resolveCurrentMemberActorId: vi.fn().mockResolvedValue('member-1'),
}))

vi.mock('@/lib/cache/local-cache', () => ({
  upsertSessionsBatch: (...args: unknown[]) => localCacheMocks.upsertSessionsBatch(...args),
  upsertSessionParticipantsBatch: (...args: unknown[]) =>
    localCacheMocks.upsertSessionParticipantsBatch(...args),
  upsertSessionWorkspacesBatch: (...args: unknown[]) =>
    localCacheMocks.upsertSessionWorkspacesBatch(...args),
}))

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: {
    getState: () => ({ currentMember: currentTeamMocks.currentMember }),
  },
}))

vi.mock('@/lib/mqtt/mqtt-bridge', () => ({
  mqttPublish: vi.fn().mockResolvedValue(undefined),
}))

describe('startAgentRuntimesAsync', () => {
  beforeEach(() => {
    resetSessionPermissionModesForTests()
    mockRuntimeStart.mockClear()
    mockSetModel.mockClear()
    backendMocks.createSessionShell.mockReset()
    backendMocks.insertOutgoingMessage.mockReset()
    backendMocks.getSessionParticipants.mockReset()
    backendMocks.listAgentDefaults.mockReset()
    backendMocks.listActorDirectoryByIds.mockReset()
    backendMocks.listDaemonWorkspaces.mockReset()
    backendMocks.createDaemonWorkspace.mockReset()
    daemonAdminMocks.getLocalDaemonActorId.mockReset()
    daemonAdminMocks.getLocalDaemonActorId.mockResolvedValue(null)
    localCacheMocks.upsertSessionsBatch.mockReset()
    localCacheMocks.upsertSessionParticipantsBatch.mockReset()
    localCacheMocks.upsertSessionWorkspacesBatch.mockReset()
    localCacheMocks.upsertSessionsBatch.mockResolvedValue(undefined)
    localCacheMocks.upsertSessionParticipantsBatch.mockResolvedValue(undefined)
    localCacheMocks.upsertSessionWorkspacesBatch.mockResolvedValue(undefined)
    currentTeamMocks.currentMember = { id: 'member-1' }
    workspaceStoreMocks.workspacePath = ''
    backendMocks.createSessionShell.mockResolvedValue({ sessionId: 'sess-1' })
    backendMocks.insertOutgoingMessage.mockResolvedValue({})
    backendMocks.listActorDirectoryByIds.mockResolvedValue([])
    backendMocks.listDaemonWorkspaces.mockResolvedValue([])
    backendMocks.getSessionParticipants.mockResolvedValue([])
  })

  function mockTables(opts: {
    participants?: Array<{ agent_id: string; workspace_id: string | null }>
    actors?: Array<{ id: string; agent_types: string[]; default_agent_type: string | null; default_workspace_id?: string | null }>
    workspaces?: Array<{ id: string; agent_id: string | null; archived?: boolean }>
  }) {
    // The participant row owns this agent's workspace for this session
    // (ADR-0005). There is no team-wide runtime table to consult and no prior
    // spawn to inherit a backend type from — the agent type comes off the actor.
    backendMocks.getSessionParticipants.mockResolvedValue(
      (opts.participants ?? []).map((r) => ({
        actor_id: r.agent_id,
        workspaceId: r.workspace_id,
        model: null,
        lastProcessedMessageId: null,
      })),
    )
    backendMocks.listAgentDefaults.mockResolvedValue(opts.actors ?? [])
    backendMocks.listActorDirectoryByIds.mockResolvedValue(
      (opts.actors ?? []).map((a) => ({
        id: a.id,
        team_id: 'team-1',
        actor_type: 'agent',
        display_name: a.id,
        default_workspace_id: a.default_workspace_id ?? null,
        agent_types: a.agent_types,
        default_agent_type: a.default_agent_type,
      })),
    )
    backendMocks.listDaemonWorkspaces.mockResolvedValue(
      (opts.workspaces ?? []).map((w) => ({
        id: w.id,
        team_id: 'team-1',
        agent_id: w.agent_id,
        created_by_member_id: null,
        name: w.id,
        path: null,
        archived: w.archived ?? false,
        created_at: '2026-05-18T00:00:00.000Z',
        updated_at: '2026-05-18T00:00:00.000Z',
      })),
    )
  }

  it('returns the backend session id after creating a shell', async () => {
    backendMocks.createSessionShell.mockResolvedValueOnce({ sessionId: 'pb_session_1' })

    const { createSessionShell } = await import('@/lib/session/session-create')
    const result = await createSessionShell({
      teamId: 'team-1',
      creatorActorId: 'member-1',
      title: 'hello',
      additionalActorIds: ['agent-1'],
    })

    expect(result.sessionId).toBe('pb_session_1')
    expect(backendMocks.createSessionShell).toHaveBeenCalledWith(expect.objectContaining({
      teamId: 'team-1',
      createdByActorId: 'member-1',
      additionalActorIds: ['agent-1'],
    }))
    expect(backendMocks.createSessionShell.mock.calls[0][0]).not.toHaveProperty('workspaceByActorId')
  })

  it.each(['session', 'workspace', 'path', 'missing'])('refuses mismatched %s in an exact shell', async mismatch => {
    backendMocks.createSessionShell.mockImplementationOnce(({ id }) => ({
      sessionId: mismatch === 'session' ? 'other' : id,
      participantWorkspaces: mismatch === 'missing' ? {} : {
        bot: { workspaceId: mismatch === 'workspace' ? 'other' : 'ws', workspacePath: mismatch === 'path' ? '/other' : '/app' },
      },
    }))
    const { createSessionShell } = await import('@/lib/session/session-create')
    await expect(createSessionShell({
      teamId: 'team', creatorActorId: 'human', title: 'Promotion', additionalActorIds: ['bot'],
      requireExactWorkspace: true, localWorkspace: { agentId: 'bot', workspaceId: 'ws', path: '/app' },
    })).rejects.toThrow('Unconfirmed session workspace')
  })

  it('refuses to move a shared seat if the server returned a different session', async () => {
    backendMocks.createSessionShell.mockResolvedValueOnce({ sessionId: 'other' })
    const { createSessionShell } = await import('@/lib/session/session-create')
    await expect(createSessionShell({
      teamId: 'team', creatorActorId: 'human', title: 'Promotion', additionalActorIds: ['bot'],
      requireExactWorkspace: 'moveAfterCreate', localWorkspace: null,
    })).rejects.toThrow('Unconfirmed session workspace')
  })

  it('forwards localWorkspace as workspaceByActorId and binds the local cache', async () => {
    backendMocks.createSessionShell.mockResolvedValueOnce({
      sessionId: 'sess-ws',
      participantWorkspaces: {
        'agent-local': { workspaceId: 'ws-picked', workspacePath: '/Users/me/copilot' },
      },
    })

    const { createSessionShell } = await import('@/lib/session/session-create')
    await createSessionShell({
      teamId: 'team-1',
      creatorActorId: 'member-1',
      title: 'hello',
      additionalActorIds: ['agent-local'],
      localWorkspace: {
        agentId: 'agent-local',
        workspaceId: 'ws-picked',
        path: '/Users/me/copilot',
      },
    })

    expect(backendMocks.createSessionShell).toHaveBeenCalledWith(expect.objectContaining({
      workspaceByActorId: { 'agent-local': 'ws-picked' },
    }))
    expect(localCacheMocks.upsertSessionWorkspacesBatch).toHaveBeenCalledWith([
      expect.objectContaining({
        sessionId: 'sess-ws',
        teamId: 'team-1',
        viewerMemberId: 'member-1',
        agentId: 'agent-local',
        workspaceId: 'ws-picked',
        workspacePath: '/Users/me/copilot',
      }),
    ])
  })

  it('does not cache a request-param binding when Cloud omits participantWorkspaces', async () => {
    backendMocks.createSessionShell.mockResolvedValueOnce({ sessionId: 'sess-ws' })

    const { createSessionShell } = await import('@/lib/session/session-create')
    await createSessionShell({
      teamId: 'team-1',
      creatorActorId: 'member-1',
      title: 'hello',
      additionalActorIds: ['agent-local'],
      localWorkspace: {
        agentId: 'agent-local',
        workspaceId: 'ws-picked',
        path: '/Users/me/copilot',
      },
    })

    expect(localCacheMocks.upsertSessionWorkspacesBatch).not.toHaveBeenCalled()
  })

  it('caches Cloud response values even when they differ from the request', async () => {
    backendMocks.createSessionShell.mockResolvedValueOnce({
      sessionId: 'sess-ws',
      participantWorkspaces: {
        'agent-local': { workspaceId: 'ws-server', workspacePath: '/Users/me/server-path' },
      },
    })

    const { createSessionShell } = await import('@/lib/session/session-create')
    await createSessionShell({
      teamId: 'team-1',
      creatorActorId: 'member-1',
      title: 'hello',
      additionalActorIds: ['agent-local'],
      localWorkspace: {
        agentId: 'agent-local',
        workspaceId: 'ws-picked',
        path: '/Users/me/copilot',
      },
    })

    expect(localCacheMocks.upsertSessionWorkspacesBatch).toHaveBeenCalledWith([
      expect.objectContaining({
        workspaceId: 'ws-server',
        workspacePath: '/Users/me/server-path',
      }),
    ])
  })

  it('does not stamp workspaceByActorId when the local agent is not a participant', async () => {
    const { createSessionShell } = await import('@/lib/session/session-create')
    await createSessionShell({
      teamId: 'team-1',
      creatorActorId: 'member-1',
      title: 'hello',
      additionalActorIds: ['remote-agent'],
      localWorkspace: {
        agentId: 'agent-local',
        workspaceId: 'ws-picked',
        path: '/Users/me/copilot',
      },
    })

    expect(backendMocks.createSessionShell.mock.calls[0][0]).not.toHaveProperty('workspaceByActorId')
    expect(localCacheMocks.upsertSessionWorkspacesBatch).not.toHaveBeenCalled()
  })

  it('createSessionWithFirstMessage passes localWorkspace into the shell', async () => {
    const { createSessionWithFirstMessage } = await import('@/lib/session/session-create')
    await createSessionWithFirstMessage({
      teamId: 'team-1',
      creatorActorId: 'member-1',
      additionalActorIds: ['agent-local'],
      agentActorIds: ['agent-local'],
      messageText: 'hi',
      localWorkspace: {
        agentId: 'agent-local',
        workspaceId: 'ws-dialog',
        path: '/tmp/other',
      },
    })

    expect(backendMocks.createSessionShell).toHaveBeenCalledWith(expect.objectContaining({
      workspaceByActorId: { 'agent-local': 'ws-dialog' },
    }))
  })

  it('resolveLocalDaemonWorkspaceBinding maps the current folder for the local daemon', async () => {
    daemonAdminMocks.getLocalDaemonActorId.mockResolvedValue('agent-local')
    workspaceStoreMocks.workspacePath = '/Users/me/copilot'
    backendMocks.listDaemonWorkspaces.mockResolvedValue([
      {
        id: 'ws-copilot',
        team_id: 'team-1',
        agent_id: 'agent-local',
        created_by_member_id: null,
        name: 'copilot',
        path: '/Users/me/copilot',
        archived: false,
        created_at: '2026-05-18T00:00:00.000Z',
        updated_at: '2026-05-18T00:00:00.000Z',
      },
    ])

    const { resolveLocalDaemonWorkspaceBinding } = await import('@/lib/session/session-create')
    await expect(
      resolveLocalDaemonWorkspaceBinding('team-1', ['agent-local']),
    ).resolves.toEqual({
      agentId: 'agent-local',
      workspaceId: 'ws-copilot',
      path: '/Users/me/copilot',
    })
  })

  it('resolveLocalDaemonWorkspaceBinding returns null when the local daemon is not a participant', async () => {
    daemonAdminMocks.getLocalDaemonActorId.mockResolvedValue('agent-local')
    workspaceStoreMocks.workspacePath = '/Users/me/copilot'

    const { resolveLocalDaemonWorkspaceBinding } = await import('@/lib/session/session-create')
    await expect(
      resolveLocalDaemonWorkspaceBinding('team-1', ['remote-agent']),
    ).resolves.toBeNull()
  })

  // ADR-0017: a folder the window has open is never registered from here.
  it('resolveLocalDaemonWorkspaceBinding never creates a workspace for the window folder', async () => {
    daemonAdminMocks.getLocalDaemonActorId.mockResolvedValue('agent-local')
    workspaceStoreMocks.workspacePath = '/Users/me/brand-new'
    backendMocks.listDaemonWorkspaces.mockResolvedValue([])

    const { resolveLocalDaemonWorkspaceBinding } = await import('@/lib/session/session-create')
    await expect(resolveLocalDaemonWorkspaceBinding('team-1', ['agent-local'])).resolves.toBeNull()
    expect(backendMocks.createDaemonWorkspace).not.toHaveBeenCalled()
  })

  it('sends opencode runtimeStart requests for this-session runtime workspace', async () => {
    mockTables({
      participants: [{ agent_id: 'agent-1', workspace_id: 'ws-opencode' }],
      actors: [{ id: 'agent-1', agent_types: [], default_agent_type: 'opencode' }],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['agent-1'],
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'agent-1',
        workspaceId: 'ws-opencode',
        worktree: '',
        agentType: AgentType.PI,
      }),
    )
  })

  it('falls back to opencode runtimeStart requests without runtime history', async () => {
    mockTables({
      participants: [{ agent_id: 'agent-2', workspace_id: 'ws-1' }],
      actors: [{ id: 'agent-2', agent_types: [], default_agent_type: null }],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['agent-2'],
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'agent-2',
        workspaceId: 'ws-1',
        worktree: '',
        agentType: AgentType.PI,
      }),
    )
  })

  it('uses the first supported agent type without runtime history', async () => {
    mockTables({
      participants: [{ agent_id: 'agent-daemon', workspace_id: 'ws-1' }],
      actors: [{ id: 'agent-daemon', agent_types: ['opencode', 'claude'], default_agent_type: null }],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['agent-daemon'],
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'agent-daemon',
        workspaceId: 'ws-1',
        worktree: '',
        agentType: AgentType.PI,
      }),
    )
  })

  it('always starts pi even when actor default_agent_type is cursor', async () => {
    mockTables({
      participants: [{ agent_id: 'agent-3', workspace_id: 'ws-1' }],
      actors: [{ id: 'agent-3', agent_types: ['claude', 'cursor'], default_agent_type: 'cursor' }],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['agent-3'],
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'agent-3',
        agentType: AgentType.PI,
      }),
    )
  })

  it('passes the selected model to runtimeStart', async () => {
    mockTables({
      participants: [{ agent_id: 'agent-4', workspace_id: 'ws-1' }],
      actors: [{ id: 'agent-4', agent_types: [], default_agent_type: 'claude' }],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['agent-4'],
      modelId: 'claude-opus-4-7',
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'agent-4',
        modelId: 'claude-opus-4-7',
      }),
    )
  })

  it('passes session permission mode to runtimeStart', async () => {
    mockTables({
      participants: [{ agent_id: 'agent-4', workspace_id: 'ws-1' }],
      actors: [{ id: 'agent-4', agent_types: [], default_agent_type: 'claude' }],
    })
    setSessionPermissionMode('sess-1', 'fullAccess')

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['agent-4'],
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-1',
        permissionMode: 'full_access',
        rememberPermission: true,
      }),
    )
  })

  it('applies the selected model after runtimeStart accepts the runtime', async () => {
    mockTables({
      participants: [{ agent_id: 'agent-6', workspace_id: 'ws-1' }],
      actors: [{ id: 'agent-6', agent_types: [], default_agent_type: 'opencode' }],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['agent-6'],
      modelId: 'opencode/deepseek-v4-flash-free',
    })

    expect(mockSetModel).toHaveBeenCalledWith({
      targetActorId: 'agent-6',
      runtimeId: 'rt-1',
      modelId: 'opencode/deepseek-v4-flash-free',
      timeoutMs: 20_000,
    })
  })

  it('uses the selected backend instead of prior runtime backend_type', async () => {
    mockTables({
      participants: [{ agent_id: 'agent-5', workspace_id: 'ws-1' }],
      actors: [{ id: 'agent-5', agent_types: [], default_agent_type: 'opencode' }],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['agent-5'],
      agentType: AgentType.CLAUDE_CODE,
      modelId: 'claude-sonnet-4-6',
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'agent-5',
        agentType: AgentType.CLAUDE_CODE,
        modelId: 'claude-sonnet-4-6',
      }),
    )
  })

  it('does not create a workspace on existing-session start when participant lookup fails', async () => {
    daemonAdminMocks.getLocalDaemonActorId.mockResolvedValue('agent-7')
    backendMocks.getSessionParticipants.mockRejectedValue(new Error('participants unavailable'))
    backendMocks.listAgentDefaults.mockResolvedValue([
      { id: 'agent-7', agent_types: [], default_agent_type: null },
    ])
    workspaceStoreMocks.workspacePath = '/Users/me/TeamClu'

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    const result = await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['agent-7'],
    })

    expect(backendMocks.createDaemonWorkspace).not.toHaveBeenCalled()
    expect(mockRuntimeStart).not.toHaveBeenCalled()
    expect(result.failures[0]?.code).toBe('session_workspace_unbound')
  })

  it('takes the workspace from the participant row, not the actor default', async () => {
    backendMocks.getSessionParticipants.mockResolvedValue([
      { actor_id: 'agent-8', workspaceId: 'ws-this-session', model: null, lastProcessedMessageId: null },
    ])
    backendMocks.listAgentDefaults.mockRejectedValue(new Error('agent defaults unavailable'))
    backendMocks.listActorDirectoryByIds.mockResolvedValue([
      { id: 'agent-8', team_id: 'team-1', actor_type: 'agent', display_name: 'agent-8',
        default_workspace_id: 'ws-actor-default', agent_types: [], default_agent_type: null },
    ])
    backendMocks.listDaemonWorkspaces.mockResolvedValue([])

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['agent-8'],
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'agent-8',
        workspaceId: 'ws-this-session',
        worktree: '',
        agentType: AgentType.PI,
      }),
    )
  })

  it('legacy unbound participant uses the agent default, not the current window or owned[0]', async () => {
    daemonAdminMocks.getLocalDaemonActorId.mockResolvedValue('agent-local')
    workspaceStoreMocks.workspacePath = '/Users/me/copilot-ws-v2'
    mockTables({
      participants: [{ agent_id: 'agent-local', workspace_id: null }],
      actors: [
        {
          id: 'agent-local',
          agent_types: [],
          default_agent_type: null,
          default_workspace_id: 'ws-accounting',
        },
      ],
      workspaces: [
        { id: 'ws-accounting', agent_id: 'agent-local' },
        { id: 'ws-copilot', agent_id: 'agent-local' },
      ],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-new',
      teamId: 'team-1',
      agentActorIds: ['agent-local'],
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'agent-local',
        workspaceId: 'ws-accounting',
      }),
    )
  })

  it('does not use owned[0] when a legacy participant has no default workspace', async () => {
    mockTables({
      participants: [{ agent_id: 'agent-local', workspace_id: null }],
      actors: [{ id: 'agent-local', agent_types: [], default_agent_type: null }],
      workspaces: [
        { id: 'ws-accounting', agent_id: 'agent-local' },
        { id: 'ws-copilot', agent_id: 'agent-local' },
      ],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    const result = await startAgentRuntimesAsync({
      sessionId: 'sess-new',
      teamId: 'team-1',
      agentActorIds: ['agent-local'],
    })

    expect(mockRuntimeStart).not.toHaveBeenCalled()
    expect(result.failures[0]?.code).toBe('session_workspace_unbound')
  })

  it('ignores workspaceIdHint and uses the participant binding for the local daemon', async () => {
    daemonAdminMocks.getLocalDaemonActorId.mockResolvedValue('agent-10')
    mockTables({
      participants: [{ agent_id: 'agent-10', workspace_id: 'ws-session' }],
      actors: [{ id: 'agent-10', agent_types: [], default_agent_type: null, default_workspace_id: 'ws-default' }],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['agent-10'],
      workspaceIdHint: 'ws-from-send',
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'agent-10',
        workspaceId: 'ws-session',
        worktree: '',
      }),
    )
  })

  it('ignores workspaceIdHint for remote agents and uses per-agent lookup', async () => {
    daemonAdminMocks.getLocalDaemonActorId.mockResolvedValue('local-agent')
    mockTables({
      participants: [{ agent_id: 'remote-agent', workspace_id: 'ws-session' }],
      actors: [
        {
          id: 'remote-agent',
          agent_types: ['opencode'],
          default_agent_type: 'opencode',
          default_workspace_id: 'ws-remote-default',
        },
      ],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['remote-agent'],
      workspaceIdHint: 'ws-from-desktop-local',
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'remote-agent',
        workspaceId: 'ws-session',
        worktree: '',
      }),
    )
  })

  it('applies workspaceIdHint only to the local daemon in a mixed batch', async () => {
    daemonAdminMocks.getLocalDaemonActorId.mockResolvedValue('local-agent')
    mockTables({
      participants: [
        { agent_id: 'local-agent', workspace_id: 'ws-local-participant' },
        { agent_id: 'remote-agent', workspace_id: 'ws-remote-participant' },
      ],
      actors: [
        { id: 'local-agent', agent_types: ['opencode'], default_agent_type: 'opencode' },
        {
          id: 'remote-agent',
          agent_types: ['opencode'],
          default_agent_type: 'opencode',
          default_workspace_id: 'ws-remote-default',
        },
      ],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['local-agent', 'remote-agent'],
      workspaceIdHint: 'ws-from-desktop-local',
    })

    expect(mockRuntimeStart).toHaveBeenCalledTimes(2)
    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'local-agent',
        workspaceId: 'ws-local-participant',
      }),
    )
    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'remote-agent',
        workspaceId: 'ws-remote-participant',
        worktree: '',
      }),
    )
  })

  it('sends the cloud workspace UUID straight to runtimeStart for the local daemon agent', async () => {
    daemonAdminMocks.getLocalDaemonActorId.mockResolvedValue('agent-12')
    mockTables({
      participants: [{ agent_id: 'agent-12', workspace_id: 'cloud-ws-1' }],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['agent-12'],
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'agent-12',
        workspaceId: 'cloud-ws-1',
        worktree: '',
      }),
    )
  })

  it('sends the cloud workspace id for remote agents without any daemon pre-registration', async () => {
    daemonAdminMocks.getLocalDaemonActorId.mockResolvedValue('local-agent')
    mockTables({
      participants: [{ agent_id: 'remote-agent', workspace_id: 'ws-remote' }],
      actors: [
        {
          id: 'remote-agent',
          agent_types: ['opencode'],
          default_agent_type: 'opencode',
          default_workspace_id: 'ws-remote',
        },
      ],
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['remote-agent'],
    })

    expect(mockRuntimeStart).toHaveBeenCalledWith(
      expect.objectContaining({
        targetActorId: 'remote-agent',
        workspaceId: 'ws-remote',
        worktree: '',
      }),
    )
  })

  it('returns failures when runtimeStart is rejected', async () => {
    mockTables({
      participants: [{ agent_id: 'remote-agent', workspace_id: 'ws-1' }],
      actors: [{ id: 'remote-agent', agent_types: ['opencode'], default_agent_type: 'opencode' }],
    })
    mockRuntimeStart.mockResolvedValueOnce({
      accepted: false,
      runtimeId: '',
      sessionId: 'sess-1',
      rejectedReason: 'daemon busy',
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    const { failures } = await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['remote-agent'],
    })

    expect(failures).toEqual([
      { agentActorId: 'remote-agent', code: 'runtime_rejected', reason: 'daemon busy' },
    ])
  })

  it('returns failures when runtimeStart throws (e.g. RPC timeout)', async () => {
    mockTables({
      participants: [{ agent_id: 'remote-agent', workspace_id: 'ws-1' }],
      actors: [{ id: 'remote-agent', agent_types: ['opencode'], default_agent_type: 'opencode' }],
    })
    mockRuntimeStart.mockRejectedValueOnce(new Error('RPC timeout'))

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    const { failures } = await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['remote-agent'],
    })

    expect(failures).toEqual([
      { agentActorId: 'remote-agent', code: 'runtime_rpc_failed', reason: 'RPC timeout' },
    ])
  })

  it('returns accepted runtime ids and can skip post-start setModel', async () => {
    mockTables({
      participants: [{ agent_id: 'remote-agent', workspace_id: 'ws-1' }],
      actors: [{ id: 'remote-agent', agent_types: ['opencode'], default_agent_type: 'opencode' }],
    })
    mockRuntimeStart.mockResolvedValueOnce({
      accepted: true,
      runtimeId: 'spawn-abc',
      sessionId: 'sess-1',
      rejectedReason: '',
    })

    const { startAgentRuntimesAsync } = await import('@/lib/session/session-create')
    const { failures, runtimeIdsByAgent } = await startAgentRuntimesAsync({
      sessionId: 'sess-1',
      teamId: 'team-1',
      agentActorIds: ['remote-agent'],
      modelId: 'opencode/big-pickle',
      skipModelApply: true,
    })

    expect(failures).toEqual([])
    expect(runtimeIdsByAgent).toEqual({ 'remote-agent': 'spawn-abc' })
    expect(mockSetModel).not.toHaveBeenCalled()
  })
})
