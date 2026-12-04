import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest'
import i18n from '@/lib/i18n'

vi.mock('@/lib/daemon/local-agent-install', () => ({
  refreshAfterLocalAgentInstall: vi.fn(async () => {}),
}))

// Hoisted, mutable test state shared with the module mocks below.
const h = vi.hoisted(() => ({
  isTauriVal: true,
  currentTeam: null as { id: string } | null,
  currentMemberName: null as string | null,
  daemonTeam: null as string | null,
  // Successive probe results; the last entry persists once the queue drains.
  probeQueue: [] as Array<{ ok: boolean; reason?: string; baseUrl?: string }>,
  invokeCalls: [] as string[],
  registerArgs: null as { workspacePath?: string } | null,
  workspacePath: '/home/u/projects/app',
  installServiceShouldThrow: false,
  currentUserId: 'user-1' as string | null,
  localActorId: 'actor-1' as string | null,
  // This machine's id as the local daemon reports it. null simulates an
  // unreachable/older daemon, which must fail loudly rather than mint a new id.
  deviceId: 'device-1' as string | null,
  ensureCalls: [] as Array<Record<string, unknown>>,
  // When set, ensure-for-device waits on it — lets a test hold a bind open.
  ensureGate: null as Promise<void> | null,
  // (team, device) → agent, mirroring what the server's unique index guarantees.
  deviceAgents: new Map<string, string>(),
  // What `amuxd doctor` reports for the managed runtime, as the setup store
  // sees it, plus every `setup_install` the flow ran. Default: all in place.
  runtimeRows: [] as Array<{ id: string; optional: boolean; present: boolean }>,
  installCalls: [] as string[],
  installShouldThrow: false,
  // When set, setup_install waits on it — lets a test hold an install open.
  installGate: null as Promise<void> | null,
  // Simulate the Copilot 361 split-brain: install-pi reports success but
  // doctor still looks at the branded home and says the runtime is missing.
  installLeavesRuntimeMissing: false,
  // Held open to keep a cloud-auth read in flight across a later refresh.
  cloudAuthGate: null as Promise<void> | null,
  cloudAuthStatus: 'unknown' as 'ok' | 'expired' | 'unknown',
  // Support mode (lib/admin/support-session) and the invite URL daemon_init got.
  support: false,
  initInviteUrl: null as string | null,
}))

vi.mock('@/lib/admin/support-session', () => ({
  isInSupportSession: () => h.support,
}))

const runtimeRows = (present: boolean) => [
  { id: 'amuxd', title: 'amuxd', optional: false, present: true, version: '1.0.0' },
  { id: 'node', title: 'Node.js', optional: false, present, version: present ? '24.20.0' : null },
  { id: 'pi', title: 'Pi', optional: false, present, version: present ? '0.84.2' : null },
  { id: 'git', title: 'git', optional: true, present: true, version: '2.50' },
]

vi.mock('@/lib/utils', () => ({ isTauri: () => h.isTauriVal }))
vi.mock('@tauri-apps/api/path', () => ({
  homeDir: async () => '/home/u',
  join: async (...parts: string[]) => parts.join('/'),
}))
vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    actors: {
      // GET .../agents/for-device — the lookup that decides silent-bind vs prompt.
      findAgentForDevice: vi.fn(async (input: Record<string, unknown>) => {
        const agentId = h.deviceAgents.get(`${input.teamId}:${input.deviceId}`) ?? null
        return { agentId, displayName: agentId ? 'Existing robot' : null }
      }),
      // Stands in for POST /v1/teams/:id/agents/ensure-for-device: idempotent per
      // (team, device), so a second call returns the same agent with created:false.
      ensureAgentForDevice: vi.fn(async (input: Record<string, unknown>) => {
        h.ensureCalls.push(input)
        if (h.ensureGate) await h.ensureGate
        const key = `${input.teamId}:${input.deviceId}`
        const existing = h.deviceAgents.get(key)
        const agentId = existing ?? `agent-for-${input.deviceId}-in-${input.teamId}`
        if (!existing) h.deviceAgents.set(key, agentId)
        return {
          agentId,
          token: `invite-${h.ensureCalls.length}`,
          expiresAt: null,
          created: !existing,
        }
      }),
    },
  }),
}))
vi.mock('@/stores/member-preferences-store', () => ({
  useMemberPreferencesStore: {
    getState: () => ({
      ensureLoaded: vi.fn(async () => {}),
      defaultAgentId: null,
      setDefaultAgent: vi.fn(async () => {}),
    }),
  },
}))
vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: {
    getState: () => ({
      team: h.currentTeam,
      currentMember: { id: 'member-1', displayName: h.currentMemberName },
    }),
  },
}))
vi.mock('@/lib/daemon/daemon-workspaces', () => ({
  createDaemonWorkspace: vi.fn(async (input: { path: string; name: string }) => ({
    id: 'ws-cloud-1',
    teamId: 't1',
    agentId: 'actor-1',
    createdByMemberId: 'member-1',
    name: input.name,
    path: input.path,
    archived: false,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  })),
  getCurrentDaemonWorkspaceAgent: vi.fn(async () => ({
    id: 'actor-1',
    displayName: 'Local',
    agentTypes: [],
    defaultAgentType: null,
    defaultWorkspaceId: null,
    status: 'online',
    lastActiveAt: null,
  })),
  setAgentDefaultWorkspace: vi.fn(async () => {}),
}))
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: { getState: () => ({ session: h.currentUserId ? { user: { id: h.currentUserId } } : null }) },
}))
vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: {
    getState: () => ({ workspacePath: h.workspacePath }),
  },
}))
vi.mock('@/lib/daemon/daemon-local-client', () => ({
  invalidateDaemonConnection: vi.fn(),
  probeDaemonHttp: vi.fn(async () =>
    h.probeQueue.length > 1
      ? h.probeQueue.shift()!
      : (h.probeQueue[0] ?? { ok: false, reason: 'not_running' }),
  ),
  // Default to 'unknown' so the ready path's cloud-session probe is a no-op in
  // these orchestration tests (auto-heal is covered separately).
  fetchDaemonCloudAuthStatus: vi.fn(async () => {
    if (h.cloudAuthGate) await h.cloudAuthGate
    return h.cloudAuthStatus
  }),
  fetchDaemonDeviceId: vi.fn(async () => h.deviceId),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@/lib/telemetry/runtime-install-report', () => ({ reportRuntimeInstallFailure: vi.fn() }))
vi.mock('@/lib/daemon/daemon-agent-admin', () => ({
  getLocalDaemonActorId: vi.fn(async () => h.localActorId),
}))
vi.mock('@/lib/daemon/daemon-paths', () => ({
  daemonHomeDisplayPath: '~/.amuxd-copilot361',
  daemonManagedLogDisplayPath: '~/.amuxd-copilot361/logs/amuxd.managed.log',
  daemonPortFileDisplayPath: '~/.amuxd-copilot361/run/amuxd.http.port',
  daemonTeamsDisplayPath: '~/.amuxd-copilot361/teams/',
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args?: unknown) => {
    h.invokeCalls.push(cmd)
    if (cmd === 'setup_list_requirements') return h.runtimeRows
    if (cmd === 'setup_install') {
      h.installCalls.push((args as { id: string }).id)
      if (h.installGate) await h.installGate
      if (h.installShouldThrow) throw new Error('npm ci boom')
      if (!h.installLeavesRuntimeMissing) h.runtimeRows = runtimeRows(true)
      return undefined
    }
    if (cmd === 'get_daemon_team_id') return h.daemonTeam
    if (cmd === 'get_device_hostname') return 'test-host'
    if (cmd === 'daemon_init') {
      h.initInviteUrl = (args as { inviteUrl?: string })?.inviteUrl ?? null
      h.daemonTeam = h.currentTeam?.id ?? null
      return { actorId: 'actor-1', teamId: h.daemonTeam }
    }
    if (cmd === 'daemon_ensure_running' || cmd === 'daemon_restart_managed') {
      if (h.installServiceShouldThrow) throw new Error('managed amuxd start boom')
      return undefined
    }
    if (cmd === 'register_daemon_workspace') {
      h.registerArgs = (args ?? null) as { workspacePath?: string } | null
      return { workspace_id: 'ws1', path: (args as { workspacePath?: string })?.workspacePath ?? '', display_name: 't1' }
    }
    return undefined
  }),
}))

import {
  resetDaemonOnboardingPostReadyForTests,
  useDaemonOnboardingStore,
  waitForDaemonOnboardingPostReady,
} from '../daemon-onboarding'
import { useSetupStore } from '../setup'
import { reportRuntimeInstallFailure } from '@/lib/telemetry/runtime-install-report'

const reset = () =>
  useDaemonOnboardingStore.setState({
    status: 'unknown',
    loaded: false,
    busy: false,
    error: null,
    cloudAuthExpired: false,
    healing: false,
    healError: null,
    workspaceSyncEpoch: 0,
    // The step trail is per run; a previous case's trail must not leak in.
    step: null,
    completedSteps: [],
    failedStep: null,
    daemonOutdated: false,
    runtimeInstallFailures: 0,
    runStartedAt: null,
    pendingName: null,
    completedAgent: null,
  })

beforeEach(() => {
  h.isTauriVal = true
  h.currentTeam = null
  h.currentMemberName = null
  h.daemonTeam = null
  h.probeQueue = []
  h.invokeCalls = []
  h.registerArgs = null
  h.workspacePath = '/home/u/projects/app'
  h.installServiceShouldThrow = false
  h.currentUserId = 'user-1'
  h.localActorId = 'actor-1'
  h.deviceId = 'device-1'
  h.ensureCalls = []
  h.ensureGate = null
  h.deviceAgents = new Map()
  h.runtimeRows = runtimeRows(true)
  h.installCalls = []
  h.installShouldThrow = false
  h.installGate = null
  h.installLeavesRuntimeMissing = false
  h.cloudAuthGate = null
  h.cloudAuthStatus = 'unknown'
  h.support = false
  h.initInviteUrl = null
  localStorage.clear()
  useSetupStore.setState({ requirements: [], loaded: false, installing: null, errors: {}, progress: {}, installRoute: null, probeError: null })
  resetDaemonOnboardingPostReadyForTests()
  reset()
  vi.clearAllMocks()
})

afterEach(async () => {
  await waitForDaemonOnboardingPostReady()
  resetDaemonOnboardingPostReadyForTests()
  vi.useRealTimers()
})

describe('daemon-onboarding refresh() orchestration', () => {
  it('web (non-tauri) short-circuits to ready', async () => {
    h.isTauriVal = false
    await useDaemonOnboardingStore.getState().refresh()
    const s = useDaemonOnboardingStore.getState()
    expect(s.status).toBe('ready')
    expect(s.loaded).toBe(true)
    // No daemon IPC on web.
    expect(h.invokeCalls).toEqual([])
  })

  it('unknown when there is no current team yet (does not block)', async () => {
    h.currentTeam = null
    h.daemonTeam = 't1'
    await useDaemonOnboardingStore.getState().refresh()
    expect(useDaemonOnboardingStore.getState().status).toBe('unknown')
  })

  it('the suggested agent name is the signed-in member plus Bot', async () => {
    // Not the hostname: `zhoujinliangs-Mac-mini-3` is whatever the OS calls the
    // box and says nothing about whose agent it is, which is the one thing the
    // actor list needs it to say.
    h.currentTeam = { id: 't1' }
    h.currentMemberName = '周金亮'
    h.daemonTeam = null
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()

    expect(useDaemonOnboardingStore.getState().pendingName).toMatchObject({
      suggested: '周金亮Bot',
    })
  })

  it('a machine new to the team asks for a name and writes nothing yet', async () => {
    // No member name resolved yet — falls back to the hostname rather than
    // creating an agent called "", which the server rejects.
    h.currentMemberName = null
    h.currentTeam = { id: 't1' }
    h.daemonTeam = null
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()

    const s = useDaemonOnboardingStore.getState()
    expect(s.pendingName).toMatchObject({ teamId: 't1', deviceId: 'device-1', suggested: 'test-host' })
    // Nothing is created until the user answers: abandoning the screen must not
    // leave a half-named agent behind.
    expect(h.ensureCalls).toHaveLength(0)
    expect(h.invokeCalls).not.toContain('daemon_init')
  })

  it('support mode binds without asking and marks the invite with the support account', async () => {
    h.support = true
    h.currentTeam = { id: 't1' }
    h.currentMemberName = 'TeamClu 支持'
    h.daemonTeam = 'operator-team'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()

    const s = useDaemonOnboardingStore.getState()
    expect(s.pendingName).toBeNull()
    expect(s.status).toBe('ready')
    expect(h.ensureCalls[0]).toMatchObject({ teamId: 't1', displayName: 'TeamClu 支持Bot' })
    expect(h.initInviteUrl).toContain('support_owner=member-1')
  })

  it('an ordinary bind carries no support marker', async () => {
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 'other-team'
    h.deviceAgents.set('t1:device-1', 'agent-existing')
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()

    expect(h.initInviteUrl).toBeTruthy()
    expect(h.initInviteUrl).not.toContain('support_owner')
  })

  it('naming the agent creates it under that name and finishes binding', async () => {
    h.currentTeam = { id: 't1' }
    h.daemonTeam = null
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]
    await useDaemonOnboardingStore.getState().refresh()

    await useDaemonOnboardingStore.getState().nameDeviceAgent('小助手')

    const s = useDaemonOnboardingStore.getState()
    expect(s.pendingName).toBeNull()
    expect(s.status).toBe('ready')
    expect(h.ensureCalls).toHaveLength(1)
    expect(h.ensureCalls[0]).toMatchObject({ teamId: 't1', deviceId: 'device-1', displayName: '小助手' })
    expect(h.invokeCalls).toContain('daemon_init')
    expect(h.invokeCalls).toContain('daemon_restart_managed')
  })

  // The managed runtime (#1250 / #1798): refresh may flip ready before doctor
  // so first paint is not blocked, but a missing pi still runs install and
  // ends ready (or error) once ensureRuntimeReady finishes.
  it('installs the managed runtime when doctor says it is missing', async () => {
    h.runtimeRows = runtimeRows(false)
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()
    expect(useDaemonOnboardingStore.getState().status).toBe('ready')
    await waitForDaemonOnboardingPostReady()

    const s = useDaemonOnboardingStore.getState()
    expect(h.installCalls).toEqual(['pi'])
    expect(s.status).toBe('ready')
    expect(s.completedSteps).toContain('install-runtime')
    expect(s.failedStep).toBeNull()
  })

  // Every install restarts the daemon, and every daemon start re-runs this
  // check. A check that lands mid-install must join it: starting a second
  // install there is how 23 overlapping `npm ci` runs piled up on 2026-11-04.
  it('a check that arrives during an install joins it instead of starting another', async () => {
    h.runtimeRows = runtimeRows(false)
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    let release!: () => void
    h.installGate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.probeQueue = [
      { ok: true, baseUrl: 'http://127.0.0.1:1' },
      { ok: true, baseUrl: 'http://127.0.0.1:1' },
    ]

    await useDaemonOnboardingStore.getState().refresh()
    await vi.waitFor(() => expect(h.installCalls).toEqual(['pi']))
    // The daemon comes back up while the install is still running, and its
    // post-ready check gets as far as it can before the install finishes.
    await useDaemonOnboardingStore.getState().refresh()
    await new Promise((resolve) => setTimeout(resolve, 50))
    release()
    await waitForDaemonOnboardingPostReady()

    expect(h.installCalls).toEqual(['pi'])
    expect(useDaemonOnboardingStore.getState().status).toBe('ready')
  })

  it('does not run the install when the runtime is already in place', async () => {
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()

    expect(h.installCalls).toEqual([])
    expect(useDaemonOnboardingStore.getState().completedSteps).not.toContain('install-runtime')
    expect(useDaemonOnboardingStore.getState().status).toBe('ready')
  })

  // A daemon older than the app reports no managed rows at all, so they come
  // back `present: false` and read exactly like a machine that needs an
  // install. Running one changes nothing and the re-check still says missing —
  // which is how this used to end on "installed but does not report as ready",
  // pointing at a runtime that was fine.
  it('names the stale daemon instead of installing a runtime that is already there', async () => {
    h.runtimeRows = runtimeRows(false).map((r) =>
      r.id === 'node' || r.id === 'pi'
        ? { ...r, blocker: 'daemon_outdated', blockerFound: '0.4.1-beta.40', blockerRequired: '0.4.1-beta.44' }
        : r,
    )
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()

    const s = useDaemonOnboardingStore.getState()
    expect(h.installCalls).toEqual([])
    expect(s.status).toBe('error')
    expect(s.failedStep).toBe('install-runtime')
    expect(s.daemonOutdated).toBe(true)
    expect(s.error).toContain('0.4.1-beta.40')
    expect(s.error).toContain('0.4.1-beta.44')
  })

  it('names the branded managed log when install succeeds but doctor still says missing', async () => {
    h.runtimeRows = runtimeRows(false)
    h.installLeavesRuntimeMissing = true
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()

    const s = useDaemonOnboardingStore.getState()
    expect(h.installCalls).toEqual(['pi'])
    expect(s.status).toBe('error')
    expect(s.failedStep).toBe('install-runtime')
    expect(s.error).toContain('~/.amuxd-copilot361/logs/amuxd.managed.log')
    expect(s.error).not.toContain('~/.amuxd/logs/')
  })

  it('stops at install-runtime, by name, when the install fails', async () => {
    h.runtimeRows = runtimeRows(false)
    h.installShouldThrow = true
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()

    const s = useDaemonOnboardingStore.getState()
    expect(s.status).toBe('error')
    expect(s.failedStep).toBe('install-runtime')
    expect(s.error).toContain('npm ci boom')
  })

  // The failure screen offers a restart once Retry has stopped helping, and
  // every failure is reported — users stuck here rarely reach us themselves.
  it('counts consecutive install failures, reports each, and clears on success', async () => {
    h.runtimeRows = runtimeRows(false)
    h.installShouldThrow = true
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [
      { ok: true, baseUrl: 'http://127.0.0.1:1' },
      { ok: true, baseUrl: 'http://127.0.0.1:1' },
      { ok: true, baseUrl: 'http://127.0.0.1:1' },
    ]

    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()
    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()

    expect(useDaemonOnboardingStore.getState().runtimeInstallFailures).toBe(2)
    expect(reportRuntimeInstallFailure).toHaveBeenCalledTimes(2)
    expect(reportRuntimeInstallFailure).toHaveBeenLastCalledWith(
      expect.stringContaining('npm ci boom'),
      expect.objectContaining({ attempts: 2 }),
    )

    h.installShouldThrow = false
    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()
    expect(useDaemonOnboardingStore.getState().runtimeInstallFailures).toBe(0)
  })

  // Retry must hold the wizard: refresh would mark a healthy daemon 'ready'
  // first, and AuthGate unmounts the wizard on 'ready', so the retried install
  // would run and fail behind the app.
  it('retrying a runtime install never passes through ready while it runs, and fails in place', async () => {
    h.runtimeRows = runtimeRows(false)
    h.installShouldThrow = true
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]
    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()
    expect(useDaemonOnboardingStore.getState().status).toBe('error')

    const seen: string[] = []
    const unsubscribe = useDaemonOnboardingStore.subscribe((st) => seen.push(st.status))
    onTestFinished(unsubscribe)
    await useDaemonOnboardingStore.getState().retryRuntimeInstall()

    const s = useDaemonOnboardingStore.getState()
    expect(seen).not.toContain('ready')
    expect(s.status).toBe('error')
    expect(s.failedStep).toBe('install-runtime')
    expect(s.runtimeInstallFailures).toBe(2)
    expect(h.installCalls).toEqual(['pi', 'pi'])
  })

  it('a retried runtime install that succeeds finishes through refresh to ready', async () => {
    h.runtimeRows = runtimeRows(false)
    h.installShouldThrow = true
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [
      { ok: true, baseUrl: 'http://127.0.0.1:1' },
      { ok: true, baseUrl: 'http://127.0.0.1:1' },
    ]
    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()

    h.installShouldThrow = false
    await useDaemonOnboardingStore.getState().retryRuntimeInstall()
    await waitForDaemonOnboardingPostReady()

    const s = useDaemonOnboardingStore.getState()
    expect(s.status).toBe('ready')
    expect(s.runtimeInstallFailures).toBe(0)
    expect(h.installCalls).toEqual(['pi', 'pi'])
  })

  it('installs the runtime for a freshly named machine before it is ready', async () => {
    h.runtimeRows = runtimeRows(false)
    h.currentTeam = { id: 't1' }
    h.daemonTeam = null
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]
    await useDaemonOnboardingStore.getState().refresh()
    // The name is asked before anything downloads: the prompt must not wait on
    // a multi-minute install.
    expect(h.installCalls).toEqual([])

    await useDaemonOnboardingStore.getState().nameDeviceAgent('小助手')
    await waitForDaemonOnboardingPostReady()

    expect(h.installCalls).toEqual(['pi'])
    expect(useDaemonOnboardingStore.getState().status).toBe('ready')
  })

  it('a machine the team already knows binds silently, with no prompt', async () => {
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't2'
    h.deviceAgents.set('t1:device-1', 'agent-existing')
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()

    const s = useDaemonOnboardingStore.getState()
    expect(s.pendingName).toBeNull()
    expect(s.status).toBe('ready')
    expect(h.ensureCalls).toHaveLength(1)
    // Re-binding must not re-send the hostname as a rename — the API treats
    // displayName as create-only, and the client passes the stored name through.
    expect(h.ensureCalls[0]).toMatchObject({ displayName: 'Existing robot' })
    // The old team's agent is left alone — no daemon_clear anywhere.
    expect(h.invokeCalls).not.toContain('daemon_clear')
  })

  it('concurrent refreshes on one team switch bind the machine once', async () => {
    // A team switch reaches refresh() from the auth store, the current-team store
    // and AuthGate at once. Each bind claims an invite that rotates the agent's
    // credentials, so overlapping binds left the daemon holding an account the
    // agent no longer pointed at (management grants then fail with
    // agent_management_target_mismatch).
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't2'
    h.deviceAgents.set('t1:device-1', 'agent-existing')
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]
    let release!: () => void
    h.ensureGate = new Promise<void>((r) => { release = r })

    // vitest can hand the real @tauri-apps/api/core to overlapping dynamic
    // imports of the vi.mock'd one (a harness artifact). The real module only
    // forwards to __TAURI_INTERNALS__, so point that at the mock too.
    const { invoke: mockedInvoke } = await import('@tauri-apps/api/core')
    const w = window as unknown as { __TAURI_INTERNALS__?: unknown }
    w.__TAURI_INTERNALS__ = { invoke: (cmd: string, args?: unknown) => mockedInvoke(cmd, args as never) }
    onTestFinished(() => { delete w.__TAURI_INTERNALS__ })

    // The gate holds the first bind open so the later calls genuinely overlap it.
    const tick = () => new Promise((r) => setTimeout(r, 0))
    const refresh = useDaemonOnboardingStore.getState().refresh
    const runs = [refresh()]
    while (h.ensureCalls.length === 0) await tick()
    for (const opts of [undefined, { forceIdentityRebind: true }, undefined]) {
      runs.push(refresh(opts))
      await tick()
    }
    release()
    await Promise.all(runs)

    expect(h.ensureCalls).toHaveLength(1)
    expect(h.invokeCalls.filter((cmd) => cmd === 'daemon_init')).toHaveLength(1)
    expect(useDaemonOnboardingStore.getState().status).toBe('ready')
  })

  it('a forced rebind that arrives after the switch already bound this user does not bind again', async () => {
    // switchToTeam refreshes with forceIdentityRebind when the account changes
    // (teams in different orgs sign in as different accounts). AuthGate refreshes
    // on the same session change without it. When AuthGate's pass finishes first,
    // the forced pass used to bind a second time — another daemon_init and a
    // second amuxd restart for one switch.
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't2'
    h.currentUserId = 'linked-user'
    h.deviceAgents.set('t1:device-1', 'agent-existing')
    h.probeQueue = [
      { ok: true, baseUrl: 'http://127.0.0.1:1' },
      { ok: true, baseUrl: 'http://127.0.0.1:1' },
    ]

    await useDaemonOnboardingStore.getState().refresh()
    expect(h.ensureCalls).toHaveLength(1)

    await useDaemonOnboardingStore.getState().refresh({ forceIdentityRebind: true })

    expect(h.ensureCalls).toHaveLength(1)
    expect(h.invokeCalls.filter((cmd) => cmd === 'daemon_init')).toHaveLength(1)
    expect(h.invokeCalls.filter((cmd) => cmd === 'daemon_restart_managed')).toHaveLength(1)
    expect(useDaemonOnboardingStore.getState().status).toBe('ready')
  })

  it('a forced rebind still rebinds when the daemon was last bound by another account', async () => {
    const { writeDaemonOnboardingIdentity } = await import('@/lib/daemon/daemon-onboarding-identity')
    writeDaemonOnboardingIdentity({ teamId: 't1', userId: 'previous-user' })
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.currentUserId = 'linked-user'
    h.deviceAgents.set('t1:device-1', 'agent-existing')
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh({ forceIdentityRebind: true })

    expect(h.ensureCalls).toHaveLength(1)
    expect(h.invokeCalls).toContain('daemon_restart_managed')
  })

  it('switching back to a team re-binds that team’s existing agent, not a new one', async () => {
    // Name it in t1, go to t2, come back: the return trip must find the same
    // agent, or every round trip leaves a duplicate and another naming prompt.
    h.currentTeam = { id: 't1' }
    h.daemonTeam = null
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]
    await useDaemonOnboardingStore.getState().refresh()
    await useDaemonOnboardingStore.getState().nameDeviceAgent('t1-robot')
    const firstAgent = h.deviceAgents.get('t1:device-1')

    h.currentTeam = { id: 't2' }
    await useDaemonOnboardingStore.getState().refresh()
    await useDaemonOnboardingStore.getState().nameDeviceAgent('t2-robot')

    h.ensureCalls = []
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't2'
    await useDaemonOnboardingStore.getState().refresh()

    expect(useDaemonOnboardingStore.getState().pendingName).toBeNull()
    expect(h.deviceAgents.get('t1:device-1')).toBe(firstAgent)
    expect(h.deviceAgents.size).toBe(2)
    expect(h.ensureCalls).toHaveLength(1)
  })

  it('waits for a still-booting daemon instead of failing the bind', async () => {
    h.currentTeam = { id: 't1' }
    h.daemonTeam = null
    h.deviceId = null // amuxd has not bound its HTTP port yet

    vi.useFakeTimers()
    const p = useDaemonOnboardingStore.getState().refresh()
    await vi.advanceTimersByTimeAsync(600) // one poll tick, still booting
    h.deviceId = 'device-1' // …and now it answers
    await vi.advanceTimersByTimeAsync(600)
    await p

    const s = useDaemonOnboardingStore.getState()
    // Started it rather than assuming it was up, then carried on to the prompt.
    expect(h.invokeCalls).toContain('daemon_ensure_running')
    expect(s.error).toBeNull()
    expect(s.pendingName?.deviceId).toBe('device-1')
  })

  it('fails loudly when the daemon never reports this machine’s id', async () => {
    h.currentTeam = { id: 't1' }
    h.daemonTeam = null
    h.deviceId = null

    vi.useFakeTimers()
    const p = useDaemonOnboardingStore.getState().refresh()
    await vi.advanceTimersByTimeAsync(12 * 500 + 100) // drain the start-daemon poll
    await p

    const s = useDaemonOnboardingStore.getState()
    expect(s.status).toBe('error')
    // The wait is a named step, so the failure screen can say what broke instead
    // of showing a stepless "can't read this machine's id".
    expect(s.failedStep).toBe('start-daemon')
    expect(h.invokeCalls).toContain('daemon_ensure_running')
    // Never fall back to a locally minted id: that provisions a second agent for
    // a machine that already has one.
    expect(h.ensureCalls).toHaveLength(0)
    expect(s.error).toContain(i18n.t('settings.daemonOnboarding.deviceIdUnavailable'))
  })

  it('ready when team matches and the daemon is already healthy', async () => {
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]
    await useDaemonOnboardingStore.getState().refresh()
    expect(useDaemonOnboardingStore.getState().status).toBe('ready')
    // Healthy on first probe → no recovery attempt.
    expect(h.invokeCalls).not.toContain('daemon_ensure_running')
    expect(h.invokeCalls).not.toContain('daemon_restart_managed')
    expect(h.invokeCalls).not.toContain('daemon_install_service')
  })

  it('rebinds when the same team is entered under a different linked user', async () => {
    const { writeDaemonOnboardingIdentity } = await import('@/lib/daemon/daemon-onboarding-identity')
    writeDaemonOnboardingIdentity({ teamId: 't1', userId: 'previous-user' })
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.currentUserId = 'linked-user'
    // The lookup is owner-scoped server-side; this account owns one here.
    h.deviceAgents.set('t1:device-1', 'agent-existing')
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()

    // Same team, different authority: the daemon must not keep publishing under
    // credentials the previous account minted.
    expect(h.ensureCalls).toHaveLength(1)
    expect(h.invokeCalls).toContain('daemon_init')
    expect(h.invokeCalls).toContain('daemon_restart_managed')
  })

  it('a linked-account switch onto a machine with no agent of its own asks for a name', async () => {
    const { writeDaemonOnboardingIdentity } = await import('@/lib/daemon/daemon-onboarding-identity')
    writeDaemonOnboardingIdentity({ teamId: 't1', userId: 'previous-user' })
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.currentUserId = 'linked-user'
    // Owner-scoped lookup finds nothing: the agent on this machine belongs to the
    // other account, and this one names its own rather than taking it over.
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()

    expect(useDaemonOnboardingStore.getState().pendingName).not.toBeNull()
    expect(h.ensureCalls).toHaveLength(0)
  })

  it('does not rebind a matching team under the same user', async () => {
    const { writeDaemonOnboardingIdentity } = await import('@/lib/daemon/daemon-onboarding-identity')
    writeDaemonOnboardingIdentity({ teamId: 't1', userId: 'user-1' })
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    await useDaemonOnboardingStore.getState().refresh()

    // The common startup path: already bound, already this user. Re-binding here
    // would rotate the daemon's credentials (and restart it) on every launch.
    expect(h.ensureCalls).toHaveLength(0)
    expect(h.invokeCalls).not.toContain('daemon_init')
  })

  it('ready registers the active workspace when it is a real project dir', async () => {
    const { fetchDaemonCloudAuthStatus } = await import('@/lib/daemon/daemon-local-client')
    const { createDaemonWorkspace, setAgentDefaultWorkspace } = await import('@/lib/daemon/daemon-workspaces')
    vi.mocked(fetchDaemonCloudAuthStatus).mockResolvedValue('ok')
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]
    await useDaemonOnboardingStore.getState().refresh()
    expect(useDaemonOnboardingStore.getState().status).toBe('ready')
    await waitForDaemonOnboardingPostReady()
    expect(createDaemonWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 't1',
        agentId: 'actor-1',
        path: '/home/u/projects/app',
        name: 'app',
      }),
    )
    expect(setAgentDefaultWorkspace).toHaveBeenCalledWith('actor-1', 'ws-cloud-1')
    expect(h.invokeCalls).toContain('register_daemon_workspace')
    expect(h.registerArgs?.workspacePath).toBe('/home/u/projects/app')
  })

  it('skips local daemon mirror while cloud auth is expired but still registers cloud workspace', async () => {
    const { fetchDaemonCloudAuthStatus } = await import('@/lib/daemon/daemon-local-client')
    const { createDaemonWorkspace } = await import('@/lib/daemon/daemon-workspaces')
    vi.mocked(fetchDaemonCloudAuthStatus).mockResolvedValue('expired')
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]
    await useDaemonOnboardingStore.getState().refresh()
    expect(useDaemonOnboardingStore.getState().status).toBe('ready')
    await waitForDaemonOnboardingPostReady()
    // Cloud row is written with the app JWT, so Settings and the advanced
    // new-session dialog can list it.
    expect(createDaemonWorkspace).toHaveBeenCalled()
    // Local amuxd mirror needs daemon cloud auth — skipped while expired.
    expect(h.invokeCalls).not.toContain('register_daemon_workspace')
  })

  it('registers the default workspace once across repeated ready refreshes', async () => {
    const { fetchDaemonCloudAuthStatus } = await import('@/lib/daemon/daemon-local-client')
    const { createDaemonWorkspace } = await import('@/lib/daemon/daemon-workspaces')
    vi.mocked(fetchDaemonCloudAuthStatus).mockResolvedValue('ok')
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    // Each refresh that completes on its own (auth events at cold start, the
    // hourly token refresh) used to re-register. Overlapping refreshes are
    // already cancelled by the post-ready lease; these do not overlap.
    for (let i = 0; i < 3; i++) {
      await useDaemonOnboardingStore.getState().refresh()
      await waitForDaemonOnboardingPostReady()
    }

    expect(createDaemonWorkspace).toHaveBeenCalledTimes(1)
    expect(h.invokeCalls.filter((c) => c === 'register_daemon_workspace')).toHaveLength(1)
  })

  it('retries the local mirror on a later refresh when it was skipped for daemon auth', async () => {
    const { fetchDaemonCloudAuthStatus } = await import('@/lib/daemon/daemon-local-client')
    const { createDaemonWorkspace } = await import('@/lib/daemon/daemon-workspaces')
    vi.mocked(fetchDaemonCloudAuthStatus).mockResolvedValue('expired')
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]
    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()
    expect(h.invokeCalls).not.toContain('register_daemon_workspace')

    vi.mocked(fetchDaemonCloudAuthStatus).mockResolvedValue('ok')
    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()
    expect(createDaemonWorkspace).toHaveBeenCalledTimes(2)
    expect(h.invokeCalls).toContain('register_daemon_workspace')
  })

  it('registers again when the workspace path changes', async () => {
    const { fetchDaemonCloudAuthStatus } = await import('@/lib/daemon/daemon-local-client')
    const { createDaemonWorkspace } = await import('@/lib/daemon/daemon-workspaces')
    vi.mocked(fetchDaemonCloudAuthStatus).mockResolvedValue('ok')
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]
    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()
    h.workspacePath = '/home/u/projects/other'
    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()
    expect(createDaemonWorkspace).toHaveBeenCalledTimes(2)
    expect(h.registerArgs?.workspacePath).toBe('/home/u/projects/other')
  })

  it('never registers a Windows amuxd state dir as a workspace', async () => {
    const { fetchDaemonCloudAuthStatus } = await import('@/lib/daemon/daemon-local-client')
    const { createDaemonWorkspace } = await import('@/lib/daemon/daemon-workspaces')
    vi.mocked(fetchDaemonCloudAuthStatus).mockResolvedValue('ok')
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]
    h.workspacePath = 'C:\\Users\\u\\.amuxd\\teams\\t1\\workspace'
    await useDaemonOnboardingStore.getState().refresh()
    await waitForDaemonOnboardingPostReady()
    expect(createDaemonWorkspace).not.toHaveBeenCalled()
    expect(h.invokeCalls).not.toContain('register_daemon_workspace')
  })

  it('does not register a workspace while the bind is still failing', async () => {
    const { fetchDaemonCloudAuthStatus } = await import('@/lib/daemon/daemon-local-client')
    vi.mocked(fetchDaemonCloudAuthStatus).mockResolvedValue('ok')
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't2'
    h.deviceId = null // bind fails before it reaches the server

    vi.useFakeTimers()
    const p = useDaemonOnboardingStore.getState().refresh()
    await vi.advanceTimersByTimeAsync(12 * 500 + 100) // drain the start-daemon poll
    await p
    await Promise.resolve()

    // Registration is team-scoped; it must never run while the daemon is still
    // pointing at the previous team.
    expect(useDaemonOnboardingStore.getState().status).toBe('error')
    expect(h.invokeCalls).not.toContain('register_daemon_workspace')
  })

  it('matched-but-down → starting → auto-recovers to ready', async () => {
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    // refresh first probe (down), ensureHealthy probe (still down → ensure_running),
    // then the first poll iteration succeeds immediately (probe-before-sleep, #1798).
    h.probeQueue = [
      { ok: false, reason: 'not_running' },
      { ok: false, reason: 'not_running' },
      { ok: true, baseUrl: 'http://127.0.0.1:1' },
    ]
    await useDaemonOnboardingStore.getState().refresh()
    const s = useDaemonOnboardingStore.getState()
    expect(s.status).toBe('ready')
    expect(s.error).toBeNull()
    expect(h.invokeCalls).toContain('daemon_ensure_running')
  })

  it('matched-but-token-invalid that never heals → error with retry hint', async () => {
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    // Every probe stays unhealthy; recovery exhausts two ensureHealthy rounds.
    h.probeQueue = [{ ok: false, reason: 'token_invalid' }]
    vi.useFakeTimers()
    const p = useDaemonOnboardingStore.getState().refresh()
    // Probe-before-sleep: 12 polls × 11 sleeps per ensureHealthy round (#1798).
    await vi.advanceTimersByTimeAsync(2 * 11 * 500 + 100)
    await p
    const s = useDaemonOnboardingStore.getState()
    expect(s.status).toBe('error')
    // healthz answered and the root token did not. That is not "the daemon
    // never started" — retry has to restart it, and the copy says so.
    expect(s.error).toBe(i18n.t('settings.daemonOnboarding.tokenRejected'))
    expect(s.error).not.toMatch(/amuxd/)
    expect(s.failedStep).toBe('await-daemon')
    expect(h.invokeCalls.filter((c) => c === 'daemon_ensure_running')).toHaveLength(2)
  })

  it('surfaces the supervisor error when the spawn fails and the poll never sees it', async () => {
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.installServiceShouldThrow = true
    h.probeQueue = [{ ok: false, reason: 'not_running' }]
    vi.useFakeTimers()
    const p = useDaemonOnboardingStore.getState().refresh()
    await vi.advanceTimersByTimeAsync(2 * 11 * 500 + 100)
    await p
    const s = useDaemonOnboardingStore.getState()
    expect(s.status).toBe('error')
    expect(s.failedStep).toBe('await-daemon')
    // The generic "make sure it can run" line used to replace this. The
    // supervisor already named the failure; the screen has to keep it.
    expect(s.error).toContain('managed amuxd start boom')
    expect(s.completedSteps).toContain('restart-daemon')
    expect(s.completedSteps).not.toContain('cloud-auth')
  })

  it('a cloud-auth check from a healthy pass does not rewrite a later failed start', async () => {
    let release!: () => void
    h.cloudAuthGate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.cloudAuthStatus = 'ok'
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.probeQueue = [{ ok: true, baseUrl: 'http://127.0.0.1:1' }]

    const { fetchDaemonCloudAuthStatus } = await import('@/lib/daemon/daemon-local-client')
    try {
      const first = useDaemonOnboardingStore.getState().refresh()
      await first
      expect(useDaemonOnboardingStore.getState().status).toBe('ready')
      for (let i = 0; i < 20 && vi.mocked(fetchDaemonCloudAuthStatus).mock.calls.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 0))
      }
      expect(fetchDaemonCloudAuthStatus).toHaveBeenCalled()

      h.probeQueue = [{ ok: false, reason: 'not_running' }]
      vi.useFakeTimers()
      const second = useDaemonOnboardingStore.getState().refresh()
      await vi.advanceTimersByTimeAsync(2 * 11 * 500 + 100)
      await second
      vi.useRealTimers()
      release()
      await waitForDaemonOnboardingPostReady()

      const s = useDaemonOnboardingStore.getState()
      expect(s.status).toBe('error')
      expect(s.failedStep).toBe('await-daemon')
      expect(s.error).toBe(i18n.t('settings.daemonOnboarding.startFailed'))
      expect(s.completedSteps).toContain('restart-daemon')
      expect(s.completedSteps).not.toContain('cloud-auth')
    } finally {
      release()
      h.cloudAuthGate = null
      vi.useRealTimers()
    }
  })

  it('matched-but-down → auto-retries once before surfacing error', async () => {
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    // First ensureHealthy round exhausts all polls; second succeeds on first poll.
    // Probe-before-sleep: 12 failed polls → 11 sleeps (not 12).
    h.probeQueue = [
      { ok: false, reason: 'not_running' },
      ...Array.from({ length: 13 }, () => ({ ok: false, reason: 'not_running' })),
      { ok: false, reason: 'not_running' },
      { ok: true, baseUrl: 'http://127.0.0.1:1' },
    ]
    vi.useFakeTimers()
    const p = useDaemonOnboardingStore.getState().refresh()
    await vi.advanceTimersByTimeAsync(11 * 500 + 100)
    await p
    const s = useDaemonOnboardingStore.getState()
    expect(s.status).toBe('ready')
    expect(s.error).toBeNull()
    expect(h.invokeCalls.filter((c) => c === 'daemon_ensure_running')).toHaveLength(2)
  })

  it('recovery survives managed ensure throwing (falls through to polling)', async () => {
    h.currentTeam = { id: 't1' }
    h.daemonTeam = 't1'
    h.installServiceShouldThrow = true
    h.probeQueue = [
      { ok: false, reason: 'not_running' },
      { ok: false, reason: 'not_running' },
      { ok: true, baseUrl: 'http://127.0.0.1:1' },
    ]
    // Probe-before-sleep: third probe succeeds with no sleep (#1798).
    await useDaemonOnboardingStore.getState().refresh()
    expect(useDaemonOnboardingStore.getState().status).toBe('ready')
    expect(h.invokeCalls).toContain('daemon_ensure_running')
    expect(h.invokeCalls).toContain('daemon_restart_managed')
  })
})
