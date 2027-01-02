import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSessionParticipants: vi.fn(),
  listAppSessions: vi.fn(),
  getApp: vi.fn(),
  listApps: vi.fn(),
  getAppWorkBinding: vi.fn(),
  putAppWorkBinding: vi.fn(),
  listAppEnvironments: vi.fn(),
  getSession: vi.fn(),
  listCurrentActorSessions: vi.fn(),
  sessionIdByAppId: {} as Record<string, string>,
  appIdBySessionId: {} as Record<string, string>,
  getAppMainSession: vi.fn(),
  daemonAppOps: vi.fn(),
  addParticipant: vi.fn(),
  setParticipantWorkspace: vi.fn(),
  listWorkspacesByIds: vi.fn(),
  createSessionShell: vi.fn(),
  createSessionWithFirstMessage: vi.fn(),
  startAgentRuntimesAsync: vi.fn(),
  ensureAppCheckout: vi.fn(),
  bindAppWorkspaceInternals: vi.fn(),
  daemonAppWorkdir: vi.fn(),
  createDaemonWorkspace: vi.fn(),
  listDaemonWorkspaces: vi.fn(),
}))

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    apps: mocks,
    sessionMembers: {
      addParticipant: mocks.addParticipant,
      setParticipantWorkspace: mocks.setParticipantWorkspace,
    },
    sessions: { getSessionParticipants: mocks.getSessionParticipants, getSession: mocks.getSession, listCurrentActorSessions: mocks.listCurrentActorSessions },
    workspaces: { listWorkspacesByIds: mocks.listWorkspacesByIds },
  }),
}))

vi.mock('@/lib/session/session-create', () => ({
  createSessionShell: mocks.createSessionShell,
  createSessionWithFirstMessage: mocks.createSessionWithFirstMessage,
  startAgentRuntimesAsync: mocks.startAgentRuntimesAsync,
}))

vi.mock('@/stores/apps-store', () => ({
  appsCacheKey: () => "account",
  ensureAppCheckout: mocks.ensureAppCheckout,
  useAppsStore: { getState: () => mocks },
}))

vi.mock('@/lib/daemon/daemon-agent-admin', () => ({
  getLocalDaemonActorId: vi.fn().mockResolvedValue('daemon-1'),
}))

vi.mock('@/lib/actor/current-actor', () => ({
  resolveCurrentMemberActorId: vi.fn().mockResolvedValue('creator-1'),
}))

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: {
    getState: () => ({ team: { id: 'team-1' }, currentMember: { id: 'member-1' } }),
  },
}))

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: { getState: () => ({ session: { user: { id: 'user-1' } } }) },
}))

vi.mock('@/lib/utils', () => ({ isTauri: () => true }))

vi.mock('@/lib/daemon/daemon-local-client', () => ({
  daemonAppWorkdir: mocks.daemonAppWorkdir,
  daemonAppOps: mocks.daemonAppOps,
}))

vi.mock('@/lib/daemon/daemon-workspaces', () => ({
  listDaemonWorkspaces: mocks.listDaemonWorkspaces,
  createDaemonWorkspace: mocks.createDaemonWorkspace,
}))

vi.mock('@/lib/cache/local-cache', () => ({
  upsertSessionWorkspacesBatch: vi.fn(),
}))

const app = {
  id: 'app-1',
  environmentMode: 'legacy',
  teamId: 'team-1',
  name: 'Demo',
  type: 'static_web',
  workspaceId: 'ws-1',
  provisionStatus: 'ready',
} as const

beforeEach(() => {
  vi.clearAllMocks()
  mocks.daemonAppWorkdir.mockResolvedValue({ workdir: '/workdir/app-1', deviceName: 'test-host' })
  mocks.createDaemonWorkspace.mockResolvedValue({ id: 'ws-new' })
  mocks.listWorkspacesByIds.mockResolvedValue([])
  mocks.listDaemonWorkspaces.mockResolvedValue([])
  mocks.setParticipantWorkspace.mockResolvedValue(undefined)
  mocks.getAppMainSession.mockResolvedValue(null)
  mocks.getSession.mockResolvedValue(null)
  mocks.sessionIdByAppId = {}
  mocks.appIdBySessionId = {}
})

describe('ensureAppSession', () => {
  beforeEach(() => {
    mocks.ensureAppCheckout.mockResolvedValue(undefined)
    mocks.listAppSessions.mockResolvedValue([])
    mocks.addParticipant.mockResolvedValue(undefined)
  })

  it('returns null when the app has no sessions (does not create one)', async () => {
    const { ensureAppSession } = await import('@/lib/apps/app-session')
    await expect(ensureAppSession(app as never)).resolves.toBeNull()
    expect(mocks.createSessionShell).not.toHaveBeenCalled()
  })

  it('reuses the last known session through a permission-checked detail read when the list is empty', async () => {
    mocks.sessionIdByAppId = { 'app-1': 'known' }
    mocks.getSession.mockResolvedValue({ id: 'known', team_id: 'team-1', title: 'Known' })
    const { ensureAppSession } = await import('@/lib/apps/app-session')
    await expect(ensureAppSession(app as never)).resolves.toBe('known')
    expect(mocks.getSession).toHaveBeenCalledWith('known', 'team-1')
    expect(mocks.createSessionShell).not.toHaveBeenCalled()
  })

  it('does not reuse a cached session hidden by RLS or seat an agent in the app main session', async () => {
    mocks.sessionIdByAppId = { 'app-1': 'hidden' }
    mocks.getSession.mockResolvedValue(null)
    mocks.getAppMainSession.mockResolvedValue({ sessionId: 'main' })
    mocks.listAppSessions.mockResolvedValue([{ id: 'main', teamId: 'team-1' }])
    const { ensureAppSession } = await import('@/lib/apps/app-session')
    await expect(ensureAppSession(app as never, 'main')).resolves.toBeNull()
    expect(mocks.getSession).toHaveBeenCalledWith('hidden', 'team-1')
    expect(mocks.addParticipant).not.toHaveBeenCalled()
  })

  it('can reuse an application session known only to the list cache', async () => {
    const { upsertAppSessionsIntoList } = await import('@/lib/apps/app-session-list-rows')
    upsertAppSessionsIntoList('cached-app', [{
      id: 'list-cache-session',
      teamId: app.teamId,
      title: 'Cached',
      mode: 'collab',
      lastMessageAt: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }])
    mocks.getSession.mockResolvedValue({
      id: 'list-cache-session', team_id: app.teamId, title: 'Cached',
    })
    const { ensureAppSession } = await import('@/lib/apps/app-session')
    await expect(ensureAppSession({ ...app, id: 'cached-app' } as never)).resolves.toBe('list-cache-session')
    expect(mocks.getSession).toHaveBeenCalledWith('list-cache-session', app.teamId)
  })

  it('prefers the open ordinary session over the last used and newest sessions on first deploy', async () => {
    mocks.sessionIdByAppId = { 'app-1': 'last-used' }
    mocks.listAppSessions.mockResolvedValue([
      { id: 'open', teamId: 'team-1', createdAt: '2026-01-01T00:00:00Z' },
      { id: 'last-used', teamId: 'team-1', createdAt: '2026-01-02T00:00:00Z' },
      { id: 'newest', teamId: 'team-1', createdAt: '2026-01-03T00:00:00Z' },
    ])
    const { ensureAppSession } = await import('@/lib/apps/app-session')
    await expect(ensureAppSession(app as never, 'open')).resolves.toBe('open')
    expect(mocks.getSession).not.toHaveBeenCalled()
  })

  it('opens the most recent session when one exists', async () => {
    mocks.listAppSessions.mockResolvedValue([
      {
        id: 'old',
        teamId: 'team-1',
        title: 'Old',
        mode: 'collab',
        lastMessageAt: '2026-06-01T00:00:00.000Z',
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:00:00.000Z',
      },
      {
        id: 'recent',
        teamId: 'team-1',
        title: 'Recent',
        mode: 'collab',
        lastMessageAt: '2026-06-10T00:00:00.000Z',
        createdAt: '2026-06-02T00:00:00.000Z',
        updatedAt: '2026-06-10T00:00:00.000Z',
      },
    ])
    const { ensureAppSession } = await import('@/lib/apps/app-session')
    await expect(ensureAppSession(app as never)).resolves.toBe('recent')
    expect(mocks.addParticipant).toHaveBeenCalledWith('recent', 'daemon-1')
  })
})

describe('createAppSessionShell', () => {
  beforeEach(() => {
    mocks.ensureAppCheckout.mockResolvedValue(undefined)
    mocks.createSessionShell.mockResolvedValue({ sessionId: 'new-session' })
    mocks.addParticipant.mockResolvedValue(undefined)
  })

  it('creates an empty session linked to the app', async () => {
    const { createAppSessionShell } = await import('@/lib/apps/app-session')
    await expect(createAppSessionShell(app as never)).resolves.toBe('new-session')
    expect(mocks.createSessionShell).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 'team-1',
        creatorActorId: 'creator-1',
        title: 'Demo',
        appId: 'app-1',
        additionalActorIds: ['daemon-1'],
      }),
    )
  })

  it('does not repeat the setup the first time the new session is opened', async () => {
    mocks.createSessionShell.mockResolvedValue({ sessionId: 'new-session-opened' })
    const { createAppSessionShell, openAppSession } = await import('@/lib/apps/app-session')
    await createAppSessionShell(app as never)
    mocks.addParticipant.mockClear()

    await openAppSession(app as never, 'new-session-opened')

    expect(mocks.addParticipant).not.toHaveBeenCalled()
  })
})

describe('openAppSession', () => {
  beforeEach(() => {
    mocks.ensureAppCheckout.mockResolvedValue(undefined)
    mocks.addParticipant.mockResolvedValue(undefined)
  })

  it('seats the daemon and binds the checkout once, however often the session is switched to', async () => {
    // Switching back and forth in the app's session list calls this every
    // time; redoing a Cloud API write per click was what made the list slow.
    const { openAppSession } = await import('@/lib/apps/app-session')
    await openAppSession(app as never, 'switch-back-and-forth')
    await openAppSession(app as never, 'switch-back-and-forth')
    await openAppSession(app as never, 'switch-back-and-forth')

    expect(mocks.addParticipant).toHaveBeenCalledTimes(1)
    expect(mocks.addParticipant).toHaveBeenCalledWith('switch-back-and-forth', 'daemon-1')
  })

  it('tries the seat again on the next open when it failed', async () => {
    mocks.addParticipant.mockRejectedValueOnce(new Error('offline'))
    const { openAppSession } = await import('@/lib/apps/app-session')
    await openAppSession(app as never, 'seat-failed-once')
    await openAppSession(app as never, 'seat-failed-once')

    expect(mocks.addParticipant).toHaveBeenCalledTimes(2)
  })

  it('does not ask the daemon for the directory the checkout step already found', async () => {
    mocks.ensureAppCheckout.mockResolvedValue('/workdir/app-1')
    const { openAppSession } = await import('@/lib/apps/app-session')
    await openAppSession(app as never, 'known-workdir')

    expect(mocks.daemonAppWorkdir).not.toHaveBeenCalled()
  })

  it('still asks the daemon when the checkout step had no directory to give', async () => {
    mocks.ensureAppCheckout.mockResolvedValue(null)
    const { openAppSession } = await import('@/lib/apps/app-session')
    await openAppSession(app as never, 'unknown-workdir')

    expect(mocks.daemonAppWorkdir).toHaveBeenCalledWith('app-1', 'team-1')
  })
})

/**
 * The daemon's seat names the folder the file tree and runtime-start resolve
 * for it. A seat created without one gets the agent's default workspace, which
 * is how an app session showed that folder while its agent worked in the
 * checkout (#1430).
 */
describe("the local daemon's seat", () => {
  const mine = { id: 'ws-mine', agentId: 'daemon-1', archived: false, path: '/workdir/app-1' }

  beforeEach(() => {
    mocks.ensureAppCheckout.mockResolvedValue('/workdir/app-1')
    mocks.addParticipant.mockResolvedValue(undefined)
    mocks.createDaemonWorkspace.mockResolvedValue(mine)
  })

  it('is created on the checkout with a new empty session', async () => {
    mocks.createSessionShell.mockResolvedValue({ sessionId: 'seat-shell' })
    const { createAppSessionShell } = await import('@/lib/apps/app-session')
    await createAppSessionShell(app as never)

    expect(mocks.createSessionShell).toHaveBeenCalledWith(
      expect.objectContaining({
        localWorkspace: { agentId: 'daemon-1', workspaceId: 'ws-mine', path: '/workdir/app-1' },
      }),
    )
    // Already there, so nothing to move.
    expect(mocks.setParticipantWorkspace).not.toHaveBeenCalled()
  })

  it('is created on the checkout with the first session of a new app', async () => {
    mocks.createSessionWithFirstMessage.mockResolvedValue({ sessionId: 'seat-first' })
    mocks.startAgentRuntimesAsync.mockResolvedValue({ failures: [], runtimeIdsByAgent: {} })
    const { startAppFirstSession } = await import('@/lib/apps/app-session')
    await startAppFirstSession(app as never)

    expect(mocks.createSessionWithFirstMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        localWorkspace: { agentId: 'daemon-1', workspaceId: 'ws-mine', path: '/workdir/app-1' },
      }),
    )
    expect(mocks.setParticipantWorkspace).not.toHaveBeenCalled()
  })

  it('is moved onto the checkout when an existing session is opened', async () => {
    const { openAppSession } = await import('@/lib/apps/app-session')
    await openAppSession(app as never, 'seat-on-default')

    expect(mocks.setParticipantWorkspace).toHaveBeenCalledWith('seat-on-default', 'daemon-1', 'ws-mine')
  })

  // With the window already on the checkout nothing else moves, and the files
  // pane kept the "no workspace" answer it resolved before the seat did.
  it('tells the files pane to resolve again once the seat is on the checkout', async () => {
    const { sessionWorkspaceRebindRevision } = await import('@/lib/session/session-workspace-rebind')
    const before = sessionWorkspaceRebindRevision('seat-rebind-note')
    const { openAppSession } = await import('@/lib/apps/app-session')
    await openAppSession(app as never, 'seat-rebind-note')

    expect(sessionWorkspaceRebindRevision('seat-rebind-note')).toBe(before + 1)
  })

  it('is moved again on the next open when the move failed', async () => {
    mocks.setParticipantWorkspace.mockRejectedValueOnce(new Error('offline'))
    const { openAppSession } = await import('@/lib/apps/app-session')
    await openAppSession(app as never, 'seat-move-failed')
    await openAppSession(app as never, 'seat-move-failed')

    expect(mocks.setParticipantWorkspace).toHaveBeenCalledTimes(2)
  })

  // Both machines lay their home out identically and share the app's row. The
  // seat can take it, but only by a move: a Cloud API from before shared-path
  // seats refuses another agent's row at create time and fails the create.
  it("is moved onto the row another machine's daemon registered for the same path", async () => {
    mocks.listWorkspacesByIds.mockResolvedValue([
      { id: 'ws-1', name: 'w', path: '/workdir/app-1', agentId: 'daemon-other', archived: false },
    ])
    mocks.createSessionShell.mockResolvedValue({ sessionId: 'seat-shared-row' })
    const { createAppSessionShell, openAppSession } = await import('@/lib/apps/app-session')
    await createAppSessionShell(app as never)
    await openAppSession(app as never, 'seat-shared-row-opened')

    expect(mocks.createSessionShell).toHaveBeenCalledWith(
      expect.objectContaining({ localWorkspace: null }),
    )
    expect(mocks.setParticipantWorkspace).toHaveBeenCalledWith('seat-shared-row', 'daemon-1', 'ws-1')
    expect(mocks.setParticipantWorkspace).toHaveBeenCalledWith('seat-shared-row-opened', 'daemon-1', 'ws-1')
  })

  it('takes a shared row found by path instead of posting the folder again', async () => {
    // The app's own row names another machine's directory, so this machine
    // looks for a row of its own directory — which another daemon registered.
    mocks.listWorkspacesByIds.mockResolvedValue([
      { id: 'ws-1', name: 'w', path: '/elsewhere/app-1', agentId: 'daemon-other', archived: false },
    ])
    mocks.listDaemonWorkspaces.mockResolvedValue([
      { id: 'ws-shared', agentId: 'daemon-other', archived: false, path: '/workdir/app-1' },
    ])
    const { openAppSession } = await import('@/lib/apps/app-session')
    await openAppSession(app as never, 'seat-shared-by-path')

    expect(mocks.listDaemonWorkspaces).toHaveBeenCalledWith('team-1')
    expect(mocks.createDaemonWorkspace).not.toHaveBeenCalled()
    expect(mocks.setParticipantWorkspace).toHaveBeenCalledWith('seat-shared-by-path', 'daemon-1', 'ws-shared')
  })
})

describe("the app's main session (spec 2026-11-29)", () => {
  beforeEach(() => {
    mocks.ensureAppCheckout.mockResolvedValue(undefined)
    mocks.addParticipant.mockResolvedValue(undefined)
  })

  it('opening the main session leaves its agent on its own worktree', async () => {
    mocks.getAppMainSession.mockResolvedValue({ appId: 'app-1', sessionId: 'main-1', enabled: true })
    const { openAppSession } = await import('@/lib/apps/app-session')
    await openAppSession(app as never, 'main-1')
    expect(mocks.addParticipant).not.toHaveBeenCalled()
    expect(mocks.setParticipantWorkspace).not.toHaveBeenCalled()
  })

  it('opening any other app session still seats the agent on the checkout', async () => {
    mocks.getAppMainSession.mockResolvedValue({ appId: 'app-1', sessionId: 'main-1', enabled: true })
    const { openAppSession } = await import('@/lib/apps/app-session')
    await openAppSession(app as never, 'other-1')
    expect(mocks.addParticipant).toHaveBeenCalledWith('other-1', 'daemon-1')
  })

  it('turning it back on keeps the session it had', async () => {
    mocks.daemonAppOps.mockResolvedValue({ ok: true, data: {} })
    const { enableAppMainSession } = await import('@/lib/apps/app-session')
    await expect(enableAppMainSession(app as never, 'Demo · 主会话', 'main-1')).resolves.toEqual({
      ok: true,
      sessionId: 'main-1',
    })
    expect(mocks.createSessionShell).not.toHaveBeenCalled()
    expect(mocks.daemonAppOps).toHaveBeenCalledWith({
      action: 'agent_enable',
      appId: 'app-1',
      args: { session: 'main-1' },
    })
  })

  it('says why when the daemon refuses', async () => {
    mocks.daemonAppOps.mockResolvedValue({ ok: false, code: 'no_checkout', message: 'no checkout here' })
    const { enableAppMainSession } = await import('@/lib/apps/app-session')
    await expect(enableAppMainSession(app as never, 't', 'main-1')).resolves.toEqual({
      ok: false,
      message: 'no checkout here',
    })
  })
})

describe('immutable development session', () => {
  const multi = { ...app, environmentMode: 'multi' } as const
  const target = { appEnvironmentId: 'test', branch: 'main', bindingRevision: '17' }
  const pin = { ...target, appId: app.id, sessionId: 'work', repositoryId: 'github:42' }
  beforeEach(() => {
    mocks.getAppWorkBinding.mockResolvedValue(pin)
    mocks.putAppWorkBinding.mockResolvedValue(pin)
    mocks.createSessionShell.mockResolvedValue({ sessionId: 'work' })
    mocks.listAppEnvironments.mockResolvedValue({
      defaultEnvironmentId: 'prod', defaultWorkEnvironmentId: 'test',
      items: [{ ...target, lifecycle: 'active' }, { ...target, appEnvironmentId: 'prod', lifecycle: 'active' }],
    })
  })

  it('creates on work default, never calls legacy checkout or runtime main endpoint', async () => {
    const { createAppSessionShell } = await import('../app-session')
    await expect(createAppSessionShell(multi as never)).resolves.toBe('work')
    expect(mocks.putAppWorkBinding).toHaveBeenCalledWith(app.id, 'work', {
      appEnvironmentId: 'test', expectedBindingRevision: '17',
    })
    expect(mocks.ensureAppCheckout).not.toHaveBeenCalled()
    expect(mocks.getAppMainSession).not.toHaveBeenCalled()
  })

  it('never sends an opening message when the server has not confirmed legacy mode', async () => {
    const { startAppFirstSession } = await import('../app-session')
    mocks.listApps.mockResolvedValueOnce([{ ...multi, environmentMode: 'unknown' }])
    await expect(startAppFirstSession({ ...app, environmentMode: undefined } as never)).rejects.toThrow()
    expect(mocks.createSessionWithFirstMessage).not.toHaveBeenCalled()
  })

  it('refuses missing work choice even with one visible item', async () => {
    const { createAppSessionShell } = await import('../app-session')
    mocks.listAppEnvironments.mockResolvedValueOnce({ defaultWorkEnvironmentId: null, items: [{ ...target, lifecycle: 'active' }] })
    await expect(createAppSessionShell(multi as never)).rejects.toMatchObject({ reason: 'noEnvironment' })
    expect(mocks.createSessionShell).not.toHaveBeenCalled()
  })

  it('says why no session was created', async () => {
    const { createAppSessionShell } = await import('../app-session')
    mocks.listAppEnvironments.mockResolvedValueOnce({
      defaultWorkEnvironmentId: 'test', items: [{ ...target, branch: null, lifecycle: 'active' }],
    })
    await expect(createAppSessionShell(multi as never)).rejects.toMatchObject({ reason: 'branchUnbound' })
    await expect(createAppSessionShell(multi as never, { workTarget: { ...target, bindingRevision: '16' } }))
      .rejects.toMatchObject({ reason: 'environmentChanged' })
    await expect(createAppSessionShell({ ...app, environmentMode: 'unknown' } as never))
      .rejects.toMatchObject({ reason: 'upgradeRequired' })
    await expect(createAppSessionShell({ ...app, teamId: 'other' } as never))
      .rejects.toMatchObject({ reason: 'teamChanged' })
    expect(mocks.createSessionShell).not.toHaveBeenCalled()
  })

  it('history stays readable without binding but cannot start the agent before explicit confirmation', async () => {
    const { openAppSession, ensureAppWorkBinding } = await import('../app-session')
    const { waitForAppSessionSetup } = await import('../app-session-setup')
    mocks.getAppWorkBinding.mockResolvedValue(null)
    await openAppSession(multi as never, 'work')
    await expect(waitForAppSessionSetup('work')).rejects.toThrow()
    expect(mocks.addParticipant).not.toHaveBeenCalled()
    expect(mocks.putAppWorkBinding).not.toHaveBeenCalled()
    await expect(ensureAppWorkBinding(app.id, 'work', target)).resolves.toEqual(pin)
  })

  it('rejects conflicting environment and ABA without mutating the old workspace', async () => {
    const { ensureAppWorkBinding } = await import('../app-session')
    for (const change of [{ appEnvironmentId: 'prod' }, { bindingRevision: '19' }, { branch: 'feature' }]) {
      await expect(ensureAppWorkBinding(app.id, 'work', { ...target, ...change })).rejects.toThrow()
    }
    expect(mocks.putAppWorkBinding).not.toHaveBeenCalled()
    expect(mocks.setParticipantWorkspace).not.toHaveBeenCalled()
  })

  it('revalidates cached setup on reopen and runtime start without consulting new defaults', async () => {
    const { openAppSession } = await import('../app-session')
    const { waitForAppSessionSetup } = await import('../app-session-setup')
    await openAppSession(multi as never, 'work')
    mocks.getAppWorkBinding.mockRejectedValue(new Error('revoked'))
    await expect(openAppSession(multi as never, 'work')).rejects.toThrow('revoked')
    await expect(waitForAppSessionSetup('work')).rejects.toThrow('revoked')
    expect(mocks.listAppEnvironments).not.toHaveBeenCalled()
    expect(mocks.putAppWorkBinding).not.toHaveBeenCalled()
  })
})

it('separates automatic detail navigation from explicit work selection and never falls back on revocation', async () => {
  const { createAppSessionShell } = await import('../app-session')
  const { useAppEnvironmentStore } = await import('@/stores/app-environment-store')
  const scope = { accountKey: 'account', teamId: app.teamId, appId: app.id }
  const detail = { ...app, environmentMode: 'multi', appEnvironmentId: 'prod' }
  const items = ['prod', 'test'].map(appEnvironmentId => ({
    appEnvironmentId, branch: 'main', bindingRevision: '17', lifecycle: 'active',
  }))
  const page = { items, defaultEnvironmentId: 'prod', defaultWorkEnvironmentId: 'test' }
  mocks.listAppEnvironments.mockResolvedValue(page)
  mocks.getApp.mockResolvedValue(detail)
  mocks.createSessionShell.mockResolvedValue({ sessionId: 'selected' })
  mocks.putAppWorkBinding.mockImplementation(async (appId, sessionId, { appEnvironmentId }) => ({
    ...items[0], appId, sessionId, appEnvironmentId, repositoryId: 'github:42',
  }))
  const store = useAppEnvironmentStore.getState()
  await store.reload(scope)
  await createAppSessionShell(detail as never)
  expect(mocks.putAppWorkBinding.mock.calls[0][2].appEnvironmentId).toBe('test')
  await store.select(scope, 'prod')
  await createAppSessionShell(detail as never)
  expect(mocks.putAppWorkBinding.mock.calls[1][2].appEnvironmentId).toBe('prod')
  mocks.listAppEnvironments.mockResolvedValueOnce({
    ...page, items: [{ ...items[0], bindingRevision: '19' }, items[1]],
  })
  await expect(createAppSessionShell(detail as never)).rejects.toThrow()
  mocks.listAppEnvironments.mockResolvedValue({ ...page, items: items.slice(1) })
  await store.reload(scope)
  await expect(createAppSessionShell(detail as never)).rejects.toThrow()
  expect(mocks.putAppWorkBinding).toHaveBeenCalledTimes(2)
  store.clear()
})

it('rejects a mismatched response instead of restoring another session', async () => {
  const { createAppsModule } = await import('@/lib/backend/cloud-api/apps')
  const appId = '00000000-0000-0000-0000-000000000001'
  const sessionId = '00000000-0000-0000-0000-000000000002'
  const appEnvironmentId = '00000000-0000-0000-0000-000000000003'
  const path = '/v1/apps/' + appId + '/sessions/' + sessionId + '/work-binding'
  const target = { appEnvironmentId, expectedBindingRevision: '9007199254740993' }
  const row = { appId, sessionId, appEnvironmentId, repositoryId: 'github:42', branch: 'main', bindingRevision: target.expectedBindingRevision }
  const get = vi.fn().mockResolvedValue({ ...row, sessionId: appId })
  const put = vi.fn().mockResolvedValue(row)
  const apps = createAppsModule({ get, put } as never)
  await expect(apps.getAppWorkBinding(appId, sessionId)).rejects.toThrow()
  await expect(apps.putAppWorkBinding(appId, sessionId, target)).resolves.toEqual(row)
  expect(get).toHaveBeenCalledWith(path)
  expect(put).toHaveBeenCalledWith(path, target)
})

describe('cold runtime start', () => {
  const multi = { ...app, environmentMode: 'multi' }
  beforeEach(() => {
    mocks.listApps.mockResolvedValue([multi])
    mocks.getSession.mockImplementation(async id => ({ id, team_id: app.teamId, app_id: app.id }))
  })

  it('recovers ordinary sessions on old servers and denies cross-team app summaries', async () => {
    const { prepareRuntimeSession } = await import('../app-session-setup')
    mocks.getSession.mockResolvedValueOnce({ id: 'plain-old', team_id: app.teamId })
    mocks.listCurrentActorSessions.mockResolvedValueOnce({ rows: [], nextCursor: 'next' })
      .mockResolvedValueOnce({ rows: [{ id: 'plain-old', team_id: app.teamId, app_id: null }] })
    await prepareRuntimeSession('plain-old', app.teamId)
    expect(mocks.listApps).not.toHaveBeenCalled()
    mocks.listApps.mockResolvedValueOnce([{ ...multi, teamId: 'other' }])
    await expect(prepareRuntimeSession('hidden', app.teamId)).rejects.toThrow('unavailable')
    expect(mocks.getAppWorkBinding).not.toHaveBeenCalled()
  })

  it('refuses missing and revoked bindings before any agent seat', async () => {
    const { prepareRuntimeSession } = await import('../app-session-setup')
    mocks.getAppWorkBinding.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('revoked'))
    await expect(prepareRuntimeSession('cold-empty', app.teamId)).rejects.toThrow()
    await expect(prepareRuntimeSession('cold-denied', app.teamId)).rejects.toThrow('revoked')
    expect(mocks.addParticipant).not.toHaveBeenCalled()
    expect(mocks.createDaemonWorkspace).not.toHaveBeenCalled()
  })

  it('restores a valid cold workspace and skips ordinary sessions', async () => {
    const { prepareRuntimeSession } = await import('../app-session-setup')
    mocks.getSession.mockResolvedValueOnce({ id: 'plain', team_id: app.teamId, app_id: null })
    await prepareRuntimeSession('plain', app.teamId)
    expect(mocks.listApps).not.toHaveBeenCalled()
    mocks.getAppWorkBinding.mockResolvedValue({ sessionId: 'cold-valid', appId: app.id })
    mocks.createDaemonWorkspace.mockResolvedValue({ id: 'local-ws', agentId: 'daemon-1', archived: false })
    await prepareRuntimeSession('cold-valid', app.teamId)
    expect(mocks.setParticipantWorkspace).toHaveBeenCalledWith('cold-valid', 'daemon-1', 'local-ws')
  })

  it('leaves only the creator if pinning fails', async () => {
    const { createAppSessionShell } = await import('../app-session')
    mocks.listAppEnvironments.mockResolvedValue({ defaultWorkEnvironmentId: 'test',
      items: [{ appEnvironmentId: 'test', branch: 'main', bindingRevision: '17', lifecycle: 'active' }] })
    mocks.createSessionShell.mockResolvedValue({ sessionId: 'put-failed' })
    mocks.putAppWorkBinding.mockRejectedValue(new Error('revoked'))
    await expect(createAppSessionShell(multi as never)).rejects.toThrow('revoked')
    expect(mocks.createSessionShell).toHaveBeenCalledWith(expect.objectContaining({
      additionalActorIds: [], localWorkspace: null,
    }))
    expect(mocks.createDaemonWorkspace).not.toHaveBeenCalled()
    expect(mocks.addParticipant).not.toHaveBeenCalled()
    expect(mocks.setParticipantWorkspace).not.toHaveBeenCalled()
  })
})

it('enables a scoped runtime session independently of development bindings', async () => {
  const { enableAppMainSession } = await import('../app-session')
  mocks.daemonAppOps.mockResolvedValue({ ok: true, data: {} })
  mocks.createSessionShell.mockResolvedValue({ sessionId: 'runtime' })
  const scoped = { ...app, environmentMode: 'multi', appEnvironmentId: 'test', canManageDeployment: true }
  await expect(enableAppMainSession(scoped as never, 'Main')).resolves.toEqual({ ok: true, sessionId: 'runtime' })
  expect(mocks.daemonAppOps).toHaveBeenCalledWith({
    action: 'agent_enable', appId: app.id, appEnvironmentId: 'test', args: { session: 'runtime' },
  })
  expect(mocks.putAppWorkBinding).not.toHaveBeenCalled()
  expect(mocks.getAppWorkBinding).not.toHaveBeenCalled()
})

it('accepts a work conflict for runtime only on fresh proof of the exact active main session', async () => {
  const { prepareRuntimeSession } = await import('../app-session-setup')
  mocks.getSession.mockResolvedValue({ id: 'runtime', team_id: app.teamId, app_id: app.id })
  mocks.listApps.mockResolvedValue([{ ...app, environmentMode: 'multi' }])
  mocks.getAppWorkBinding.mockRejectedValue({ code: 'app_work_binding_conflict' })
  mocks.listAppEnvironments.mockResolvedValue({ items: [{ appEnvironmentId: 'test', lifecycle: 'active' }] })
  mocks.getAppMainSession.mockResolvedValueOnce({ appId: app.id, sessionId: 'runtime', enabled: true, worktreePath: '/worktree' })
  await prepareRuntimeSession('runtime', app.teamId)
  expect(mocks.getAppMainSession).toHaveBeenCalledWith({ appId: app.id, appEnvironmentId: 'test' })
  expect(mocks.setParticipantWorkspace).not.toHaveBeenCalled()
  await expect(prepareRuntimeSession('runtime', app.teamId)).rejects.toThrow()
})

it('creates an app checkout session without pinning a work environment or sending a prompt', async () => {
  const { createPromotionShell } = await import('../app-session')
  mocks.createDaemonWorkspace.mockResolvedValue({ id: 'ws-new', agentId: 'daemon-1', archived: false })
  mocks.listApps.mockResolvedValue([{ ...app, environmentMode: 'multi' }])
  mocks.createSessionShell.mockResolvedValue({ sessionId: 'promotion' })
  const result = await createPromotionShell({
    teamId: app.teamId, appId: app.id, userId: 'user-1', actorId: 'creator-1',
    agentId: 'daemon-1', title: 'Promotion', current: () => true,
  })
  expect(result).toMatchObject({ sessionId: 'promotion', workspaceId: 'ws-new' })
  expect(mocks.createSessionShell).toHaveBeenCalledWith(expect.objectContaining({
    appId: app.id, additionalActorIds: ['daemon-1'], requireExactWorkspace: true,
  }))
  expect(mocks.putAppWorkBinding).not.toHaveBeenCalled()
  expect(mocks.createSessionWithFirstMessage).not.toHaveBeenCalled()
})

it.each(['ok', 'wrong seat', 'wrong path', 'wrong session', 'move failed'])('checks the shared promotion workspace after moving the seat: %s', async scenario => {
  const { createPromotionShell } = await import('../app-session')
  const shared = { id: 'ws-1', path: '/workdir/app-1', agentId: 'other', archived: false }
  mocks.listApps.mockResolvedValue([{ ...app, environmentMode: 'multi' }])
  mocks.listWorkspacesByIds.mockResolvedValueOnce([shared]).mockResolvedValue([
    scenario === 'wrong path' ? { ...shared, path: '/elsewhere' } : shared,
  ])
  mocks.createSessionShell.mockResolvedValue({ sessionId: 'promotion' })
  mocks.getSessionParticipants.mockResolvedValue([
    { session_id: 'promotion', actor_id: 'creator-1' },
    { session_id: scenario === 'wrong session' ? 'other' : 'promotion', actor_id: 'daemon-1',
      workspaceId: scenario === 'wrong seat' ? 'other' : 'ws-1' },
  ])
  if (scenario === 'move failed') mocks.setParticipantWorkspace.mockRejectedValueOnce(new Error('failed'))
  const result = createPromotionShell({
    teamId: app.teamId, appId: app.id, userId: 'user-1', actorId: 'creator-1',
    agentId: 'daemon-1', title: 'Promotion', current: () => true,
  })
  if (scenario === 'ok') await expect(result).resolves.toMatchObject({ workspaceId: 'ws-1', path: shared.path })
  else await expect(result).rejects.toThrow()
  expect(mocks.createSessionShell).toHaveBeenCalledWith(expect.objectContaining({ localWorkspace: null }))
  expect(mocks.setParticipantWorkspace).toHaveBeenCalledWith('promotion', 'daemon-1', 'ws-1')
  expect(mocks.putAppWorkBinding).not.toHaveBeenCalled()
})
