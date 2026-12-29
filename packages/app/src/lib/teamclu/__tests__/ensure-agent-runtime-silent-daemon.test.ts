import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  startAgentRuntimesAsync: vi.fn(),
  resolveAgentDevicePresence: vi.fn(),
  listParticipants: vi.fn(),
  addParticipant: vi.fn(),
  resolveSessionWorkspaceHintForRuntimeStart: vi.fn(),
  waitForTeamcluRpcReady: vi.fn(),
  toastError: vi.fn(),
  reportRuntimeStartFailure: vi.fn(),
  recordRuntimeEnsureAttempt: vi.fn(),
  lastRpcResponseAt: vi.fn(),
  pingAgentLiveness: vi.fn(),
  knownLocalDaemonActorId: null as string | null,
}))

vi.mock('@/lib/session/session-create', () => ({
  startAgentRuntimesAsync: (...a: unknown[]) => mocks.startAgentRuntimesAsync(...a),
}))
vi.mock('@/lib/daemon/teamclu-rpc', () => ({
  setModel: vi.fn(),
  waitForTeamcluRpcReady: (...a: unknown[]) => mocks.waitForTeamcluRpcReady(...a),
  lastRpcResponseAt: (...a: unknown[]) => mocks.lastRpcResponseAt(...a),
  pingAgentLiveness: (...a: unknown[]) => mocks.pingAgentLiveness(...a),
}))
vi.mock('@/lib/daemon/local-daemon-identity', () => ({
  getKnownLocalDaemonActorId: () => mocks.knownLocalDaemonActorId,
}))
vi.mock('@/lib/agent/agent-device-reachability', () => ({
  resolveAgentDevicePresence: (...a: unknown[]) => mocks.resolveAgentDevicePresence(...a),
}))
vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    sessions: { getSession: async (id: string, team_id: string) => ({ id, team_id, app_id: null }) },
    sessionMembers: {
      listParticipants: (...a: unknown[]) => mocks.listParticipants(...a),
      addParticipant: (...a: unknown[]) => mocks.addParticipant(...a),
    },
  }),
}))
vi.mock('@/lib/session/session-live-subscriptions', () => ({
  ensureSessionLiveSubscribed: vi.fn(async () => {}),
}))
vi.mock('@/lib/teamclu/resolve-runtime-start-workspace', () => ({
  resolveSessionWorkspaceHintForRuntimeStart: (...a: unknown[]) =>
    mocks.resolveSessionWorkspaceHintForRuntimeStart(...a),
}))
vi.mock('@/lib/teamclu/runtime-ensure-scheduler', () => ({
  recordRuntimeEnsureAttempt: (...a: unknown[]) => mocks.recordRuntimeEnsureAttempt(...a),
  isRuntimeEnsureWakeReason: () => false,
  shouldSkipAlreadyReadyRuntimeEnsure: () => false,
  waitForWakeRuntimeRetain: async () => ({ status: 'ready', stillNeeded: [] }),
}))
vi.mock('@/lib/telemetry/runtime-error-report', async (importOriginal) => ({
  // Spread the real module so pure helpers the module under test calls
  // (`isCancelledRuntimeFailure`) keep working; only the reporters are stubbed.
  ...(await importOriginal<typeof import('@/lib/telemetry/runtime-error-report')>()),
  reportRuntimeEnsureCrash: vi.fn(),
  reportRuntimeRpcNotReady: vi.fn(),
  reportRuntimeStartFailure: (...a: unknown[]) => mocks.reportRuntimeStartFailure(...a),
}))
vi.mock('@/stores/mqtt-reconnect', () => ({
  useMqttReconnectStore: { getState: () => ({ connected: true }) },
}))
vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: { getState: () => ({ workspacePath: '/tmp/ws' }) },
}))
vi.mock('@/stores/runtime-state-store', () => ({
  useRuntimeStateStore: { getState: () => ({ byRuntimeId: {} }) },
}))
vi.mock('@/lib/agent/runtime-state-resolve', () => ({
  // Non-empty so the post-start "wait for the retain" loop exits immediately;
  // otherwise every test that reaches runtimeStart burns its full 12s budget.
  resolveRuntimeStateEntryForAgent: () => ({
    info: { availableModels: [{ id: 'prov/model' }] },
  }),
}))
vi.mock('@/lib/utils', () => ({ isTauri: () => false }))
vi.mock('@/lib/i18n', () => ({
  default: { t: (key: string, second?: unknown) => (typeof second === 'string' ? second : key) },
}))
vi.mock('sonner', () => ({ toast: { error: (...a: unknown[]) => mocks.toastError(...a) } }))
vi.mock('@/stores/acp-debug-store', () => ({
  useAcpDebugStore: { getState: () => ({ append: vi.fn() }) },
}))

const flush = () => new Promise((r) => setTimeout(r, 0))

async function setPresence(actorId: string, fastLiveness: boolean | undefined): Promise<void> {
  const { useActorPresenceStore } = await import('@/stores/actor-presence-store')
  useActorPresenceStore.getState().upsert(actorId, {
    online: true,
    displayName: actorId,
    lastUpdated: Date.now(),
    fastLiveness,
  })
}

async function ensure(agentActorIds: string[]): Promise<void> {
  const { ensureAgentRuntimesForSession } = await import('@/lib/teamclu/ensure-agent-runtime')
  await ensureAgentRuntimesForSession({ sessionId: 'sess-1', teamId: 'team-1', agentActorIds })
  await flush()
}

/**
 * #2151: retained presence says `online` for ~45s after a remote daemon goes
 * silent. The gate probes such a daemon before runtimeStart instead of letting
 * runtimeStart sit out its full 20s timeout.
 */
describe('ensureAgentRuntimesForSession — silent remote daemon', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.knownLocalDaemonActorId = null
    mocks.waitForTeamcluRpcReady.mockResolvedValue(true)
    mocks.resolveAgentDevicePresence.mockResolvedValue('online')
    mocks.listParticipants.mockResolvedValue([])
    mocks.addParticipant.mockResolvedValue(undefined)
    mocks.resolveSessionWorkspaceHintForRuntimeStart.mockResolvedValue('ws-1')
    mocks.startAgentRuntimesAsync.mockResolvedValue({ failures: [], runtimeIdsByAgent: {} })
    mocks.lastRpcResponseAt.mockReturnValue(undefined)
    mocks.pingAgentLiveness.mockResolvedValue('reachable')
  })

  beforeEach(async () => {
    const { useActorPresenceStore } = await import('@/stores/actor-presence-store')
    useActorPresenceStore.getState().clear()
    for (const id of ['agent-1', 'agent-ok', 'agent-silent', 'agent-local']) {
      await setPresence(id, true)
    }
  })

  it('does not start a remote agent whose daemon fails the probe, and does not toast', async () => {
    mocks.pingAgentLiveness.mockResolvedValue('unreachable')

    await ensure(['agent-1'])

    expect(mocks.pingAgentLiveness).toHaveBeenCalledWith({
      targetActorId: 'agent-1',
      timeoutMs: 3_000,
    })
    expect(mocks.startAgentRuntimesAsync).not.toHaveBeenCalled()
    expect(mocks.reportRuntimeStartFailure).toHaveBeenCalledWith(
      expect.objectContaining({ agentActorId: 'agent-1', code: 'device_offline' }),
      expect.anything(),
    )
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('also probes when presence is unknown', async () => {
    mocks.resolveAgentDevicePresence.mockResolvedValue('unknown')
    mocks.pingAgentLiveness.mockResolvedValue('unreachable')

    await ensure(['agent-1'])

    expect(mocks.startAgentRuntimesAsync).not.toHaveBeenCalled()
  })

  it('starts a remote agent that answers the probe', async () => {
    await ensure(['agent-1'])

    expect(mocks.pingAgentLiveness).toHaveBeenCalledTimes(1)
    expect(mocks.startAgentRuntimesAsync).toHaveBeenCalledWith(
      expect.objectContaining({ agentActorIds: ['agent-1'] }),
    )
  })

  it('skips the probe for a daemon that answered a moment ago', async () => {
    mocks.lastRpcResponseAt.mockReturnValue(Date.now() - 500)

    await ensure(['agent-1'])

    expect(mocks.pingAgentLiveness).not.toHaveBeenCalled()
    expect(mocks.startAgentRuntimesAsync).toHaveBeenCalled()
  })

  // #2157: the window used to be 15s, so a daemon that went silent right after
  // answering was let through to a 20s runtimeStart timeout.
  it('probes a daemon whose last answer is a few seconds old', async () => {
    mocks.lastRpcResponseAt.mockReturnValue(Date.now() - 3_000)

    await ensure(['agent-1'])

    expect(mocks.pingAgentLiveness).toHaveBeenCalledTimes(1)
  })

  it('never probes the local daemon', async () => {
    mocks.knownLocalDaemonActorId = 'agent-local'

    await ensure(['agent-local'])

    expect(mocks.pingAgentLiveness).not.toHaveBeenCalled()
    expect(mocks.startAgentRuntimesAsync).toHaveBeenCalled()
  })

  // #2157: an older daemon queues the probe behind its message pump, so a busy
  // one would read as offline while alive. Such daemons are not probed.
  it('never probes a daemon that does not advertise fastLiveness', async () => {
    await setPresence('agent-1', undefined)
    mocks.pingAgentLiveness.mockResolvedValue('unreachable')

    await ensure(['agent-1'])

    expect(mocks.pingAgentLiveness).not.toHaveBeenCalled()
    expect(mocks.startAgentRuntimesAsync).toHaveBeenCalled()
  })

  it('does not probe an agent with no presence entry yet', async () => {
    const { useActorPresenceStore } = await import('@/stores/actor-presence-store')
    useActorPresenceStore.getState().clear()

    await ensure(['agent-1'])

    expect(mocks.pingAgentLiveness).not.toHaveBeenCalled()
    expect(mocks.startAgentRuntimesAsync).toHaveBeenCalled()
  })

  it('stays fail-open when the probe is indeterminate', async () => {
    mocks.pingAgentLiveness.mockResolvedValue('indeterminate')

    await ensure(['agent-1'])

    expect(mocks.startAgentRuntimesAsync).toHaveBeenCalled()
  })

  it('drops only the silent daemon from a mixed batch', async () => {
    mocks.pingAgentLiveness.mockImplementation(async ({ targetActorId }: { targetActorId: string }) =>
      targetActorId === 'agent-silent' ? 'unreachable' : 'reachable',
    )

    await ensure(['agent-ok', 'agent-silent'])

    expect(mocks.startAgentRuntimesAsync).toHaveBeenCalledWith(
      expect.objectContaining({ agentActorIds: ['agent-ok'] }),
    )
  })
})
