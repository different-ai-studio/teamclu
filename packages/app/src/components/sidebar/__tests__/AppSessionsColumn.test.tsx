import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { AppSessionsColumn, sortAppSessionsForDisplay } from '../AppSessionsColumn'
import { useAppsStore } from '@/stores/apps-store'
import { useTabsStore, selectActiveTab } from '@/stores/tabs'
import { AppSessionError } from '@/lib/apps/app-session-error'
import i18n from '@/lib/i18n'
import { useCurrentTeamStore } from '@/stores/current-team'
import { useSessionSelectionStore } from '@/stores/session-selection-store'
import { useSessionListStore } from '@/stores/session-list-store'
import { useRuntimeStateStore } from '@/stores/runtime-state-store'
import { useActorPresenceStore } from '@/stores/actor-presence-store'
import { create } from '@bufbuild/protobuf'
import { AgentStatus, RuntimeInfoSchema } from '@/lib/proto/amux_pb'
import type { AppRow, AppSessionRow } from '@/lib/backend/types'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

// Sidebar UI primitives call useSidebar() which requires a SidebarProvider.
vi.mock('@/components/ui/sidebar', () => ({
  useSidebar: () => ({ state: 'expanded', open: true, setOpen: () => {}, toggleSidebar: () => {} }),
}))
vi.mock('@/components/app-sidebar', () => ({ SidebarCollapseToggle: () => null }))
vi.mock('@/components/ui/traffic-lights', () => ({ TrafficLights: () => null }))

const listAppSessions = vi.fn()
const getAppMainSession = vi.fn()
const getSession = vi.fn()
const updateSessionTitle = vi.fn()
const archiveSession = vi.fn()
vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    apps: { listAppSessions, getAppMainSession },
    sessions: {
      getSession,
      updateSessionTitle: (...a: unknown[]) => updateSessionTitle(...a),
      archiveSession: (...a: unknown[]) => archiveSession(...a),
    },
  }),
}))

vi.mock('sonner', () => ({
  toast: { error: vi.fn() },
}))

const mocks = vi.hoisted(() => ({
  openAppSession: vi.fn(),
  createAppSessionShell: vi.fn(),
  switchToSession: vi.fn(),
  switchToSessionWorkspaceIfNeeded: vi.fn(),
}))

vi.mock('@/lib/apps/app-session', () => ({
  openAppSession: mocks.openAppSession,
  createAppSessionShell: mocks.createAppSessionShell,
}))

vi.mock('@/stores/ui', () => ({
  useUIStore: { getState: () => ({ switchToSession: mocks.switchToSession }) },
}))

vi.mock('@/lib/session/session-by-workspace', () => ({
  switchToSessionWorkspaceIfNeeded: mocks.switchToSessionWorkspaceIfNeeded,
}))

vi.mock('@/components/sidebar/SessionDetailDialog', () => ({
  SessionDetailDialog: ({ sessionId }: { sessionId: string | null }) =>
    sessionId ? <div data-testid="session-detail-dialog">{sessionId}</div> : null,
}))

function row(p: Partial<AppSessionRow>): AppSessionRow {
  return {
    id: 'id',
    teamId: 't',
    title: 'title',
    mode: 'collab',
    lastMessageAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...p,
  }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const app: AppRow = {
  id: 'app-1',
  teamId: 'team-1',
  name: 'Alpha',
  slug: 'app-1',
  type: 'static_web',
  visibility: 'personal',
  workspaceId: null,
  gitRemoteUrl: null,
  gitAuthKind: null,
  provisionStatus: 'ready',
  fcStatus: null,
  fcEndpoint: null,
  publicUrl: null,
  authMode: 'none',
  runtime: 'node',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
} as AppRow

describe('sortAppSessionsForDisplay', () => {
  it('orders by lastMessageAt then createdAt descending', () => {
    const sorted = sortAppSessionsForDisplay([
      row({ id: 'a', lastMessageAt: '2026-06-01T00:00:00.000Z' }),
      row({ id: 'b', lastMessageAt: '2026-06-10T00:00:00.000Z' }),
      row({ id: 'c', lastMessageAt: null, createdAt: '2026-06-08T00:00:00.000Z' }),
    ])
    expect(sorted.map((r) => r.id)).toEqual(['b', 'c', 'a'])
  })
})

describe('AppSessionsColumn', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.removeItem('teamclu.sessionList.archivedIds')
    for (const key of Object.keys(localStorage)) {
      if (key.endsWith('-pinned-sessions')) localStorage.removeItem(key)
    }
    updateSessionTitle.mockResolvedValue(true)
    archiveSession.mockResolvedValue(undefined)
    useSessionListStore.setState({ rows: [], error: null, pinnedSessionIds: [] })
    getAppMainSession.mockResolvedValue(null)
    getSession.mockResolvedValue(null)
    listAppSessions.mockResolvedValue([row({ id: 's1', title: 'First' })])
    useAppsStore.setState({ items: [app], selectedAppId: 'app-1' })
    useCurrentTeamStore.setState({ team: { id: 'team-1' } as never })
    useSessionSelectionStore.setState({ activeSessionId: null })
    mocks.openAppSession.mockResolvedValue(undefined)
    mocks.switchToSession.mockImplementation(async (id: string) => {
      useSessionSelectionStore.setState({ activeSessionId: id })
    })
    mocks.switchToSessionWorkspaceIfNeeded.mockResolvedValue(undefined)
  })

  describe('environments and failed creation', () => {
    const pilot = { ...app, environmentMode: 'pilot', environmentCapabilities: { canManageEnvironments: true } } as AppRow
    const lastToast = () => vi.mocked(toast.error).mock.lastCall as unknown as
      [string, { description: string; action?: { label: string; onClick: () => void } }]
    const create = async (target: AppRow) => {
      render(<AppSessionsColumn app={target} />)
      fireEvent.click(screen.getAllByRole('button', { name: '新建会话' })[0])
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
      return lastToast()
    }
    beforeEach(() => {
      useTabsStore.getState().closeAll()
      vi.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => { vi.mocked(console.error).mockRestore() })

    it('opens environment management for an app without sessions', async () => {
      listAppSessions.mockResolvedValue([])
      render(<AppSessionsColumn app={pilot} />)
      await screen.findByText('此应用还没有会话')
      const entries = screen.getAllByRole('button', { name: '管理环境' })
      expect(entries).toHaveLength(2)
      for (const entry of entries) {
        useTabsStore.getState().closeAll()
        fireEvent.click(entry)
        expect(selectActiveTab(useTabsStore.getState())?.target).toBe('app-settings:app-1')
      }
    })

    it('offers no environment management for legacy apps', () => {
      render(<AppSessionsColumn app={{ ...app, environmentMode: 'legacy' }} />)
      expect(screen.queryByRole('button', { name: '管理环境' })).not.toBeInTheDocument()
    })

    it('guides to branch binding when the work environment has none', async () => {
      mocks.createAppSessionShell.mockRejectedValueOnce(new AppSessionError('branchUnbound', 'x'))
      const [title, options] = await create(pilot)
      expect(title).toBe(i18n.t('apps.sessionFailure.title'))
      expect(options.description).toBe(i18n.t('apps.sessionFailure.branchUnbound'))
      options.action!.onClick()
      expect(selectActiveTab(useTabsStore.getState())?.target).toBe('app-settings:app-1')
    })

    it('sends members who cannot bind a branch to an admin', async () => {
      mocks.createAppSessionShell.mockRejectedValueOnce(new AppSessionError('branchUnbound', 'x'))
      const [, options] = await create({ ...pilot, environmentCapabilities: { canManageEnvironments: false } })
      expect(options.description).toBe(i18n.t('apps.sessionFailure.askAdmin'))
      expect(options.action).toBeUndefined()
    })

    it.each([
      [() => Promise.resolve(null), () => i18n.t('apps.sessionFailure.noActor')],
      [() => Promise.reject({ status: 403, code: 'forbidden' }), () => i18n.t('apps.sessionFailure.forbidden')],
      [() => Promise.reject({ status: 409, code: 'app_work_binding_conflict' }), () => i18n.t('apps.sessionFailure.environmentChanged')],
      [() => Promise.reject(new Error('network timeout')), () => 'network timeout'],
    ])('explains other failures (%#)', async (outcome, expected) => {
      mocks.createAppSessionShell.mockImplementationOnce(outcome)
      const [, options] = await create(pilot)
      expect(options.description).toBe(expected())
      expect(options.action).toBeUndefined()
    })
  })

  it('names the app it is showing', async () => {
    render(<AppSessionsColumn app={app} />)
    expect(screen.getByText(/Alpha/)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('First')).toBeInTheDocument())
  })

  it('opens the visible main session ahead of a newer empty shell', async () => {
    getAppMainSession.mockResolvedValue({ sessionId: 'main' })
    listAppSessions.mockResolvedValue([
      row({ id: 'shell', title: 'Empty shell', createdAt: '2026-02-01T00:00:00Z' }),
      row({ id: 'main', title: 'Main with history' }),
    ])
    render(<AppSessionsColumn app={app} />)
    await waitFor(() => expect(mocks.openAppSession).toHaveBeenCalledWith(app, 'main'))
    expect(mocks.createAppSessionShell).not.toHaveBeenCalled()
  })

  it('checks session RLS before opening a main session missing from the list', async () => {
    getAppMainSession.mockResolvedValue({ sessionId: 'hidden-main' })
    listAppSessions.mockResolvedValue([])
    render(<AppSessionsColumn app={app} />)
    await waitFor(() => expect(getSession).toHaveBeenCalledWith('hidden-main', app.teamId))
    expect(mocks.openAppSession).not.toHaveBeenCalled()
    expect(mocks.createAppSessionShell).not.toHaveBeenCalled()
  })

  it('recovers the readable main session when the app list is temporarily empty', async () => {
    getAppMainSession.mockResolvedValue({ sessionId: 'main' })
    listAppSessions.mockResolvedValue([])
    getSession.mockResolvedValue({ id: 'main', team_id: app.teamId, title: 'Main with history' })
    render(<AppSessionsColumn app={app} />)
    expect(await screen.findByText('Main with history')).toBeInTheDocument()
    expect(mocks.openAppSession).toHaveBeenCalledWith(app, 'main')
  })

  it('closing returns to the app list by clearing the selection', () => {
    render(<AppSessionsColumn app={app} />)
    fireEvent.click(screen.getByRole('button', { name: '返回应用列表' }))
    expect(useAppsStore.getState().selectedAppId).toBe(null)
  })

  it('switches to the session without waiting for its setup', async () => {
    // The setup is daemon calls and Cloud API round trips on a first open;
    // awaiting it first is what made every click in this list feel stuck.
    const setup = deferred()
    mocks.openAppSession.mockReturnValue(setup.promise)
    render(<AppSessionsColumn app={app} />)

    fireEvent.click(await screen.findByText('First'))

    await waitFor(() =>
      expect(mocks.switchToSession).toHaveBeenCalledWith('s1', { keepSidebarFilter: true }),
    )
    expect(mocks.openAppSession).toHaveBeenCalledWith(app, 's1')
    expect(useAppsStore.getState().appIdBySessionId.s1).toBe('app-1')
    expect(mocks.switchToSessionWorkspaceIfNeeded).not.toHaveBeenCalled()

    setup.resolve()
  })

  it('resolves the workspace again once the binding has landed', async () => {
    // The switch looked the workspace up before the binding existed, so a
    // session opened for the first time on this machine found none.
    render(<AppSessionsColumn app={app} />)
    fireEvent.click(await screen.findByText('First'))

    await waitFor(() =>
      expect(mocks.switchToSessionWorkspaceIfNeeded).toHaveBeenCalledWith('team-1', 's1'),
    )
  })

  it('renames from the pencil and locks the title', async () => {
    // The list cache drops a row whose team is not the current one, so this
    // fixture has to match or the rename has nothing to patch.
    listAppSessions.mockResolvedValue([row({ id: 's1', title: 'First', teamId: 'team-1' })])
    render(<AppSessionsColumn app={app} />)
    await screen.findByText('First')

    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    const input = screen.getByRole('textbox', { name: '重命名' })
    fireEvent.change(input, { target: { value: '报价讨论' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(updateSessionTitle).toHaveBeenCalledWith('s1', '报价讨论', { lock: true }),
    )
    expect(await screen.findByText('报价讨论')).toBeInTheDocument()
    expect(useSessionListStore.getState().rows.find((r) => r.id === 's1')?.title).toBe('报价讨论')
  })

  it('renames on double-click', async () => {
    render(<AppSessionsColumn app={app} />)
    fireEvent.doubleClick(await screen.findByText('First'))
    const input = screen.getByRole('textbox', { name: '重命名' })
    fireEvent.change(input, { target: { value: '第二稿' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(screen.getByText('第二稿')).toBeInTheDocument())
  })

  it('drops an unchanged name without calling the server', async () => {
    render(<AppSessionsColumn app={app} />)
    fireEvent.doubleClick(await screen.findByText('First'))
    fireEvent.keyDown(screen.getByRole('textbox', { name: '重命名' }), { key: 'Enter' })
    expect(updateSessionTitle).not.toHaveBeenCalled()
    expect(screen.getByText('First')).toBeInTheDocument()
  })

  it('keeps the old name and reports it when the server refuses', async () => {
    updateSessionTitle.mockResolvedValueOnce(false)
    render(<AppSessionsColumn app={app} />)
    fireEvent.click(await screen.findByRole('button', { name: '重命名' }))
    const input = screen.getByRole('textbox', { name: '重命名' })
    fireEvent.change(input, { target: { value: '报价讨论' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('会话改名失败'))
    expect(screen.getByText('First')).toBeInTheDocument()
    expect(screen.queryByText('报价讨论')).not.toBeInTheDocument()
  })

  it('pins a session into the same pinned group chat uses', async () => {
    render(<AppSessionsColumn app={app} />)
    await screen.findByText('First')

    fireEvent.click(screen.getByRole('button', { name: 'Pin to top' }))

    expect(await screen.findByTestId('app-session-pinned')).toHaveTextContent('Pinned')
    expect(useSessionListStore.getState().pinnedSessionIds).toContain('s1')
    expect(screen.getByRole('button', { name: 'Unpin' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Unpin' }))

    expect(screen.queryByTestId('app-session-pinned')).not.toBeInTheDocument()
    expect(useSessionListStore.getState().pinnedSessionIds).not.toContain('s1')
  })

  it('opens session details the same way a chat row does', async () => {
    render(<AppSessionsColumn app={app} />)
    fireEvent.click(await screen.findByRole('button', { name: 'View detail' }))
    expect(await screen.findByTestId('session-detail-dialog')).toHaveTextContent('s1')
  })

  it('archives a session the same way chat does, and lists it under Archived', async () => {
    useSessionListStore.setState({
      rows: [{
        id: 's1',
        title: 'First',
        team_id: 'team-1',
        mode: 'collab',
        idea_id: null,
        last_message_at: null,
        last_message_preview: null,
        has_unread: false,
        has_mention: false,
        app_id: 'app-1',
        source: 'user',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      }],
    })
    render(<AppSessionsColumn app={app} />)
    await screen.findByText('First')

    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))

    await waitFor(() => expect(archiveSession).toHaveBeenCalledWith('s1', expect.any(String)))
    expect(screen.getByTestId('app-session-archived')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument()
    expect(useSessionListStore.getState().rows.find((r) => r.id === 's1')).toBeUndefined()
  })

  it('keeps the session in the live list when archive fails', async () => {
    archiveSession.mockRejectedValueOnce(new Error('denied'))
    render(<AppSessionsColumn app={app} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Archive' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not archive this session'))
    expect(screen.queryByTestId('app-session-archived')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Archive' })).toBeInTheDocument()
  })

  it('restores an archived session into the live list and the chat cache', async () => {
    listAppSessions.mockResolvedValue([
      row({ id: 's1', title: 'First', teamId: 'team-1', archivedAt: '2026-11-01T00:00:00.000Z' }),
    ])
    render(<AppSessionsColumn app={app} />)
    await screen.findByRole('button', { name: 'Restore' })
    expect(useSessionListStore.getState().rows.find((r) => r.id === 's1')).toBeUndefined()

    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))

    await waitFor(() => expect(archiveSession).toHaveBeenCalledWith('s1', null))
    expect(screen.queryByTestId('app-session-archived')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Archive' })).toBeInTheDocument()
    expect(useSessionListStore.getState().rows.find((r) => r.id === 's1')?.title).toBe('First')
  })

  it('shows a title changed from the session list', async () => {
    render(<AppSessionsColumn app={app} />)
    await screen.findByText('First')

    useSessionListStore.setState({
      rows: [{
        id: 's1',
        title: '别处改的',
        team_id: 'team-1',
        mode: 'collab',
        idea_id: null,
        last_message_at: null,
        last_message_preview: null,
        has_unread: false,
        has_mention: false,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      }],
    })

    expect(await screen.findByText('别处改的')).toBeInTheDocument()
  })

  it('leaves the workspace alone when the user has already moved on', async () => {
    const setup = deferred()
    mocks.openAppSession.mockReturnValue(setup.promise)
    render(<AppSessionsColumn app={app} />)
    fireEvent.click(await screen.findByText('First'))
    await waitFor(() => expect(mocks.switchToSession).toHaveBeenCalled())

    useSessionSelectionStore.setState({ activeSessionId: 'somewhere-else' })
    setup.resolve()
    await setup.promise
    await new Promise((r) => setTimeout(r, 0))

    expect(mocks.switchToSessionWorkspaceIfNeeded).not.toHaveBeenCalled()
  })

  it('still switches when the setup fails', async () => {
    mocks.openAppSession.mockRejectedValue(new Error('daemon down'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<AppSessionsColumn app={app} />)
    fireEvent.click(await screen.findByText('First'))

    await waitFor(() => expect(mocks.switchToSession).toHaveBeenCalled())
    await waitFor(() => expect(error).toHaveBeenCalled())
    expect(mocks.switchToSessionWorkspaceIfNeeded).not.toHaveBeenCalled()
    error.mockRestore()
  })

  describe('opening the app', () => {
    beforeEach(() => {
      listAppSessions.mockResolvedValue([
        row({ id: 'old', title: 'Older', lastMessageAt: '2026-11-01T00:00:00.000Z' }),
        row({ id: 'new', title: 'Newer', lastMessageAt: '2026-11-20T00:00:00.000Z' }),
      ])
    })

    it('opens the top live session and leaves an archived one closed', async () => {
      listAppSessions.mockResolvedValue([
        row({ id: 'old', title: 'Older', lastMessageAt: '2026-11-01T00:00:00.000Z' }),
        row({
          id: 'new',
          title: 'Newer',
          lastMessageAt: '2026-11-20T00:00:00.000Z',
          archivedAt: '2026-11-21T00:00:00.000Z',
        }),
      ])
      useSessionSelectionStore.setState({ activeSessionId: 'some-chat' })
      render(<AppSessionsColumn app={app} />)
      await waitFor(() =>
        expect(mocks.switchToSession).toHaveBeenCalledWith('old', { keepSidebarFilter: true }),
      )
      expect(useSessionListStore.getState().rows.find((r) => r.id === 'new')).toBeUndefined()
      expect(screen.getByTestId('app-session-archived')).toBeInTheDocument()
    })

    it('opens the top session once the list loads', async () => {
      useSessionSelectionStore.setState({ activeSessionId: 'some-chat' })
      render(<AppSessionsColumn app={app} />)
      await waitFor(() =>
        expect(mocks.switchToSession).toHaveBeenCalledWith('new', { keepSidebarFilter: true }),
      )
      expect(mocks.openAppSession).toHaveBeenCalledWith(app, 'new')
      expect(mocks.switchToSession).toHaveBeenCalledTimes(1)
    })

    it('does nothing when the app has no sessions', async () => {
      listAppSessions.mockResolvedValue([])
      useSessionSelectionStore.setState({ activeSessionId: 'some-chat' })
      render(<AppSessionsColumn app={app} />)
      await waitFor(() => expect(listAppSessions).toHaveBeenCalled())
      await new Promise((r) => setTimeout(r, 0))
      expect(mocks.switchToSession).not.toHaveBeenCalled()
      expect(useSessionSelectionStore.getState().activeSessionId).toBe('some-chat')
    })

    it('stays on a session of this app that is already open', async () => {
      useSessionSelectionStore.setState({ activeSessionId: 'old' })
      render(<AppSessionsColumn app={app} />)
      await screen.findByText('Older')
      await new Promise((r) => setTimeout(r, 0))
      expect(mocks.switchToSession).not.toHaveBeenCalled()
    })

    it('does not override a session the user picked while the list loaded', async () => {
      let release!: (rows: AppSessionRow[]) => void
      listAppSessions.mockReturnValue(new Promise((res) => { release = res }))
      mocks.createAppSessionShell.mockResolvedValue('fresh')
      render(<AppSessionsColumn app={app} />)
      fireEvent.click(screen.getByRole('button', { name: /新建/ }))
      await waitFor(() => expect(mocks.switchToSession).toHaveBeenCalledWith('fresh', { keepSidebarFilter: true }))
      release([row({ id: 'new', title: 'Newer' })])
      await screen.findByText('Newer')
      await new Promise((r) => setTimeout(r, 0))
      expect(mocks.switchToSession).toHaveBeenCalledTimes(1)
    })

    it('prevents duplicate session creation on repeated clicks while request is pending and recovers after failure', async () => {
      let rejectCreate!: (err: Error) => void
      mocks.createAppSessionShell
        .mockImplementationOnce(() => new Promise<string | null>((_res, rej) => { rejectCreate = rej }))
        .mockResolvedValueOnce('recovered-session')

      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        render(<AppSessionsColumn app={app} />)
        const createBtn = screen.getByRole('button', { name: '新建会话' })

        // Rapid clicks before React re-renders AND clicks while disabled
        fireEvent.click(createBtn)
        fireEvent.click(createBtn)
        fireEvent.click(createBtn)

        expect(mocks.createAppSessionShell).toHaveBeenCalledTimes(1)
        expect(createBtn).toBeDisabled()

        // Fail the first request — button must recover
        rejectCreate(new Error('network timeout'))
        await waitFor(() => expect(createBtn).not.toBeDisabled())

        // Retry succeeds
        fireEvent.click(createBtn)
        await waitFor(() => expect(mocks.createAppSessionShell).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(createBtn).not.toBeDisabled())
      } finally {
        consoleError.mockRestore()
      }
    })
  })

  it('shows live agent working badge and status summary on active app sessions', async () => {
    useRuntimeStateStore.getState().clear()
    useActorPresenceStore.getState().clear()
    useActorPresenceStore.getState().upsert('agent-1', {
      online: true,
      displayName: 'AppAgent',
      lastUpdated: Date.now(),
    })
    useRuntimeStateStore.getState().upsert(
      'agent-1::s1',
      'agent-1',
      create(RuntimeInfoSchema, { runtimeId: 's1', status: AgentStatus.ACTIVE }),
    )

    try {
      render(<AppSessionsColumn app={app} />)
      await screen.findByText('First')

      expect(screen.getByTestId('v2-session-activity-badge')).toBeInTheDocument()
      expect(screen.getByTestId('app-session-row-activity-summary')).toHaveTextContent(
        'Agent is working…',
      )
    } finally {
      useRuntimeStateStore.getState().clear()
      useActorPresenceStore.getState().clear()
    }
  })
})
