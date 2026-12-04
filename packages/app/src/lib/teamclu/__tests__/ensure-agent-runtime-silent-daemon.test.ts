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
  probeAgentRpcReachability: vi.fn(),
  knownLocalDaemonActorId: null as string | null,
}))

vi.mock('@/lib/session/session-create', () => ({
  startAgentRuntimesAsync: (...a: unknown[]) => mocks.startAgentRuntimesAsync(...a),
}))
vi.mock('@/lib/daemon/teamclu-rpc', () => ({
  setModel: vi.fn(),
  waitForTeamcluRpcReady: (...a: unknown[]) => mocks.waitForTeamcluRpcReady(...a),
  lastRpcResponseAt: (...a: unknown[]) => mocks.lastRpcResponseAt(...a),
  probeAgentRpcReachability: (...a: unknown[]) => mocks.probeAgentRpcReachability(...a),
}))
vi.mock('@/lib/daemon/local-daemon-identity', () => ({
  getKnownLocalDaemonActorId: () => mocks.knownLocalDaemonActorId,
}))
vi.mock('@/lib/agent/agent-device-reachability', () => ({
  resolveAgentDevicePresence: (...a: unknown[]) => mocks.resolveAgentDevicePresence(...a),
}))
vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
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
    mocks.probeAgentRpcReachability.mockResolvedValue('reachable')
  })

  it('does not start a remote agent whose daemon fails the probe, and does not toast', async () => {
    mocks.probeAgentRpcReachability.mockResolvedValue('unreachable')

    await ensure(['agent-1'])

    expect(mocks.probeAgentRpcReachability).toHaveBeenCalledWith({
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
    mocks.probeAgentRpcReachability.mockResolvedValue('unreachable')

    await ensure(['agent-1'])

    expect(mocks.startAgentRuntimesAsync).not.toHaveBeenCalled()
  })

  it('starts a remote agent that answers the probe', async () => {
    await ensure(['agent-1'])

    expect(mocks.probeAgentRpcReachability).toHaveBeenCalledTimes(1)
    expect(mocks.startAgentRuntimesAsync).toHaveBeenCalledWith(
      expect.objectContaining({ agentActorIds: ['agent-1'] }),
    )
  })

  it('skips the probe for a daemon that answered recently', async () => {
    mocks.lastRpcResponseAt.mockReturnValue(Date.now() - 1_000)

    await ensure(['agent-1'])

    expect(mocks.probeAgentRpcReachability).not.toHaveBeenCalled()
    expect(mocks.startAgentRuntimesAsync).toHaveBeenCalled()
  })

  it('probes again once the last answer is older than the window', async () => {
    mocks.lastRpcResponseAt.mockReturnValue(Date.now() - 16_000)

    await ensure(['agent-1'])

    expect(mocks.probeAgentRpcReachability).toHaveBeenCalledTimes(1)
  })

  it('never probes the local daemon', async () => {
    mocks.knownLocalDaemonActorId = 'agent-local'

    await ensure(['agent-local'])

    expect(mocks.probeAgentRpcReachability).not.toHaveBeenCalled()
    expect(mocks.startAgentRuntimesAsync).toHaveBeenCalled()
  })

  it('stays fail-open when the probe is indeterminate', async () => {
    mocks.probeAgentRpcReachability.mockResolvedValue('indeterminate')

    await ensure(['agent-1'])

    expect(mocks.startAgentRuntimesAsync).toHaveBeenCalled()
  })

  it('drops only the silent daemon from a mixed batch', async () => {
    mocks.probeAgentRpcReachability.mockImplementation(async ({ targetActorId }: { targetActorId: string }) =>
      targetActorId === 'agent-silent' ? 'unreachable' : 'reachable',
    )

    await ensure(['agent-ok', 'agent-silent'])

    expect(mocks.startAgentRuntimesAsync).toHaveBeenCalledWith(
      expect.objectContaining({ agentActorIds: ['agent-ok'] }),
    )
  })
})
