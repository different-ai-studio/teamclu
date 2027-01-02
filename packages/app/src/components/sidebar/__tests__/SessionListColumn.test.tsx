import * as React from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SessionListColumn } from '../SessionListColumn'
import { useUIStore } from '@/stores/ui'
import { useSessionListStore } from '@/stores/session-list-store'
import { useSessionStore } from '@/stores/session-store'
import { useSessionParticipantStore } from '@/stores/session-participant-store'
import { useRuntimeStateStore } from '@/stores/runtime-state-store'
import { useActorPresenceStore } from '@/stores/actor-presence-store'
import { useV2StreamingStore } from '@/stores/v2-streaming-store'
import { useCronStore } from '@/stores/cron'
import { useAppsStore } from '@/stores/apps-store'
import { useWorkspaceStore } from '@/stores/workspace'
import { create } from '@bufbuild/protobuf'
import { AgentStatus, RuntimeInfoSchema } from '@/lib/proto/amux_pb'
import { appShortName } from '@/lib/config/build-config'

vi.mock('@/components/sidebar/session-search-dialog', () => ({
  SessionSearchDialog: () => null,
}))

// Sidebar UI primitives call useSidebar() which requires a SidebarProvider.
// In tests we render the column standalone, so stub these as plain wrappers
// and stub useSidebar to return an expanded sidebar by default.
vi.mock('@/components/ui/sidebar', () => ({
  SidebarMenu: ({ children }: { children: React.ReactNode }) => <ul>{children}</ul>,
  SidebarMenuItem: ({ children, className, ...rest }: React.ComponentProps<'li'>) => (
    <li
      className={['group/menu-item relative list-none', className].filter(Boolean).join(' ')}
      {...rest}
    >
      {children}
    </li>
  ),
  SidebarMenuButton: ({ children, isActive: _isActive, ...rest }: React.ComponentProps<'button'> & { isActive?: boolean }) => (
    <button {...rest}>{children}</button>
  ),
  useSidebar: () => ({ state: 'expanded', open: true, setOpen: () => {}, toggleSidebar: () => {} }),
  useSidebarSafe: () => ({ state: 'expanded', open: true, setOpen: () => {}, toggleSidebar: () => {}, openMobile: false, setOpenMobile: () => {}, isMobile: false }),
}))

vi.mock('@/components/app-sidebar', () => ({
  SidebarCollapseToggle: () => null,
}))

vi.mock('@/components/ui/traffic-lights', () => ({
  TrafficLights: () => null,
}))

const createQuickSession = vi.fn()
vi.mock('@/lib/session/create-quick-session', () => ({
  createQuickSession: (...args: unknown[]) => createQuickSession(...args),
  describeQuickSessionFailure: () => ({ title: 'fail', description: 'desc' }),
}))

vi.mock('sonner', () => ({
  toast: { error: vi.fn() },
}))

const currentTeamState = {
  team: { id: 'team-1' },
  currentMember: { id: 'member-1' },
}

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: Object.assign(
    (selector: (s: typeof currentTeamState) => unknown) => selector(currentTeamState),
    { getState: () => currentTeamState, subscribe: () => () => {} },
  ),
}))

// Apps is a remote flag, off by default. The session list only names an app
// when the build actually has the Apps surface to reach.
const features = { apps: true }
vi.mock('@/lib/config/remote-features', () => ({
  useFeatures: () => features,
}))

const PINNED_STORAGE_KEY = `${appShortName}-pinned-sessions`

const setPinnedStorage = (idsByTeam: Record<string, string[]>) => {
  localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(idsByTeam))
}

const mkSessionRow = (over: Partial<{
  id: string
  title: string
  idea_id: string | null
  has_unread: boolean
  last_message_at: string | null
  app_id: string | null
  source: string | null
}>) => ({
  id: 's1',
  title: 't',
  team_id: 'team-1',
  last_message_at: '2026-05-16T08:00:00.000Z',
  last_message_preview: null,
  mode: 'collab' as const,
  idea_id: null as string | null,
  has_unread: false,
  has_mention: false,
  source: 'user' as string | null,
  app_id: null as string | null,
  created_at: '2026-05-16T07:59:00.000Z',
  updated_at: '2026-05-16T08:00:00.000Z',
  ...over,
})

/** Only the fields the app subline reads; the rest of AppRow is irrelevant here. */
const mkAppRow = (id: string, name: string) =>
  ({ id, name, type: 'static_web' }) as never

const mkRow = (over: Partial<{ id: string; title: string; ideaId: string | null; lastMessageAt: string | null }> = {}) => ({
  id: over.id ?? 's1',
  title: over.title ?? 't',
  team_id: 'team-1',
  mode: 'collab' as const,
  idea_id: over.ideaId ?? null,
  last_message_at: over.lastMessageAt ?? '2026-05-17T08:00:00.000Z',
  last_message_preview: null,
  has_unread: false,
  has_mention: false,
  created_at: '2026-05-17T07:59:00.000Z',
  updated_at: '2026-05-17T08:00:00.000Z',
})

describe('SessionListColumn', () => {
  beforeEach(() => {
    setPinnedStorage({ 'team-1': ['s1'] })
    useUIStore.setState({ sidebarFilter: { kind: 'all' }, embedMode: false })
    createQuickSession.mockReset()
    createQuickSession.mockResolvedValue({ ok: true, agentDisplayName: 'MACPRO' })
    useSessionListStore.setState({
      rows: [
        mkRow({ id: 's1', title: 'Alpha', ideaId: null }),
        mkRow({ id: 's2', title: 'Beta', ideaId: 'idea-1' }),
        mkRow({ id: 's3', title: 'Gamma', ideaId: 'idea-1' }),
      ],
      pinnedSessionIds: ['s1'],
      highlightedSessionIds: [],
      hasMore: false,
      loading: false,
    })
    useSessionStore.setState({
      sessions: [],
      pinnedSessionIds: ['s1'],
      activeSessionId: null,
      pendingQuestions: [],
      pendingQuestionIdsBySession: {},
      sessionStatuses: {},
    } as any)
    useRuntimeStateStore.getState().clear()
    useActorPresenceStore.getState().clear()
    useV2StreamingStore.setState({
      byKey: {},
      archived: [],
      revisionBySession: {},
      persistedPlansBySession: {},
      interruptedFlushPending: {},
    })
    useSessionParticipantStore.setState({ participantsBySession: {} })
    useCronStore.setState({
      cronSessionIds: new Set<string>(),
      showCronSessions: false,
    })
    useAppsStore.setState({ items: [], load: vi.fn().mockResolvedValue(undefined) })
    useSessionListStore.setState({
      rows: [
        mkSessionRow({ id: 's1', title: 'Alpha', idea_id: null, has_unread: true }),
        mkSessionRow({ id: 's2', title: 'Beta', idea_id: 'idea-1' }),
        mkSessionRow({ id: 's3', title: 'Gamma', idea_id: 'idea-1' }),
      ],
      loading: false,
      error: null,
      hasMore: false,
      nextCursor: null,
      listKind: 'regular',
      regularHasMore: false,
      regularNextCursor: null,
      cronHasMore: false,
      cronNextCursor: null,
      attentionBySessionId: {},
      sessionKindById: {},
    })
  })

  it('shows all non-cron sessions in "all" mode', () => {
    render(<SessionListColumn />)
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(screen.getByText('Beta')).toBeInTheDocument()
    expect(screen.getByText('Gamma')).toBeInTheDocument()
  })

  it('keeps cron sessions out of the regular Sessions view', () => {
    useSessionListStore.setState({
      listKind: 'regular',
      rows: [
        mkSessionRow({ id: 's1', title: 'Alpha' }),
        mkSessionRow({ id: 's2', title: 'Beta', source: 'cron' }),
        mkSessionRow({ id: 's3', title: 'Gamma' }),
      ],
    })

    render(<SessionListColumn />)

    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(screen.queryByText('Beta')).not.toBeInTheDocument()
    expect(screen.getByText('Gamma')).toBeInTheDocument()
    expect(screen.getByTestId('v2-session-kind-dropdown')).toBeInTheDocument()
  })

  it('shows only cron sessions when listKind is cron', () => {
    useSessionListStore.setState({
      listKind: 'cron',
      rows: [
        mkSessionRow({ id: 's1', title: 'Alpha' }),
        mkSessionRow({ id: 's2', title: 'Beta', source: 'cron' }),
        mkSessionRow({ id: 's3', title: 'Gamma' }),
      ],
    })

    render(<SessionListColumn />)

    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    expect(screen.getByText('Beta')).toBeInTheDocument()
    expect(screen.queryByText('Gamma')).not.toBeInTheDocument()
  })

  it('keeps pinned filter scoped to the active list kind', () => {
    setPinnedStorage({ 'team-1': ['s1', 's2'] })
    useSessionListStore.setState({
      listKind: 'regular',
      rows: [
        mkSessionRow({ id: 's1', title: 'Pinned regular' }),
        mkSessionRow({ id: 's2', title: 'Pinned cron', source: 'cron' }),
      ],
      pinnedSessionIds: ['s1', 's2'],
      loading: false,
    })
    useUIStore.setState({ sidebarFilter: { kind: 'pinned' } })

    render(<SessionListColumn />)

    expect(screen.getByText('Pinned regular')).toBeInTheDocument()
    expect(screen.queryByText('Pinned cron')).not.toBeInTheDocument()
  })

  it('shows a quiet unread indicator for unread inactive sessions', () => {
    render(<SessionListColumn />)
    expect(screen.getByLabelText('未读')).toBeInTheDocument()
  })

  it('shows pinned sessions above regular sessions with a divider in "all" mode', () => {
    setPinnedStorage({ 'team-1': ['s1'] })
    useSessionListStore.setState({
      rows: [
        mkSessionRow({ id: 's1', title: 'Pinned old', last_message_at: '2026-05-15T08:00:00.000Z' }),
        mkSessionRow({ id: 's2', title: 'Recent', last_message_at: '2026-05-17T08:00:00.000Z' }),
      ],
      pinnedSessionIds: ['s1'],
      loading: false,
    })
    render(<SessionListColumn />)

    expect(screen.getByTestId('v2-session-pinned-header')).toHaveTextContent(/Pinned|已置顶/)
    expect(screen.getByTestId('v2-session-pinned-divider')).toBeInTheDocument()

    const titles = screen.getAllByTestId('v2-session-row-title').map((el) => el.textContent)
    expect(titles[0]).toBe('Pinned old')
    expect(titles[1]).toBe('Recent')
    expect(screen.queryByText(/Today|今天/)).not.toBeInTheDocument()
  })

  it('filters to pinned sessions in "pinned" mode', () => {
    useUIStore.setState({ sidebarFilter: { kind: 'pinned' } })
    render(<SessionListColumn />)
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(screen.queryByText('Beta')).not.toBeInTheDocument()
  })

  it('opens inline C2 more-actions dock from the trailing more control', () => {
    render(<SessionListColumn />)
    const docks = screen.getAllByTestId('v2-session-row-actions')
    expect(docks.every((el) => el.getAttribute('data-open') === 'false')).toBe(true)

    fireEvent.click(screen.getAllByTestId('v2-session-row-more')[0])

    const open = screen.getAllByTestId('v2-session-row-actions').find((el) => el.getAttribute('data-open') === 'true')
    expect(open).toBeTruthy()
    expect(within(open!).getByLabelText(/取消固定|Unpin|固定到顶部|Pin to top/)).toBeInTheDocument()
    expect(within(open!).getByLabelText(/重命名|Rename/)).toBeInTheDocument()
    expect(within(open!).getByLabelText(/查看详情|View detail/)).toBeInTheDocument()
    expect(within(open!).getByLabelText(/归档|Archive/)).toBeInTheDocument()
  })

  it('collapses the more-actions dock when the session row loses hover', () => {
    render(<SessionListColumn />)
    const more = screen.getAllByTestId('v2-session-row-more')[0]
    fireEvent.click(more)
    expect(screen.getAllByTestId('v2-session-row-actions').some((el) => el.getAttribute('data-open') === 'true')).toBe(true)

    const row = more.closest('li')
    expect(row).toBeTruthy()
    fireEvent.mouseLeave(row!)
    expect(screen.getAllByTestId('v2-session-row-actions').every((el) => el.getAttribute('data-open') === 'false')).toBe(true)
  })

  it('keeps only one more-actions dock open at a time', () => {
    render(<SessionListColumn />)
    const mores = screen.getAllByTestId('v2-session-row-more')
    fireEvent.click(mores[0])
    fireEvent.click(mores[1])
    const openDocks = screen.getAllByTestId('v2-session-row-actions').filter((el) => el.getAttribute('data-open') === 'true')
    expect(openDocks).toHaveLength(1)
  })

  it('closes the more-actions dock on Escape without selecting the session', () => {
    const switchToSession = vi.spyOn(useUIStore.getState(), 'switchToSession').mockResolvedValue()
    render(<SessionListColumn />)
    const more = screen.getAllByTestId('v2-session-row-more')[0]
    fireEvent.click(more)
    const row = more.closest('li')!
    fireEvent.keyDown(row, { key: 'Escape' })
    expect(screen.getAllByTestId('v2-session-row-actions').every((el) => el.getAttribute('data-open') === 'false')).toBe(true)
    expect(switchToSession).not.toHaveBeenCalled()
    switchToSession.mockRestore()
  })

  it('does not select the session when clicking a dock action', () => {
    const switchToSession = vi.spyOn(useUIStore.getState(), 'switchToSession').mockResolvedValue()
    render(<SessionListColumn />)
    fireEvent.click(screen.getAllByTestId('v2-session-row-more')[0])
    const open = screen.getAllByTestId('v2-session-row-actions').find((el) => el.getAttribute('data-open') === 'true')
    fireEvent.click(within(open!).getByLabelText(/重命名|Rename/))
    expect(switchToSession).not.toHaveBeenCalled()
    switchToSession.mockRestore()
  })

  it('filters by ideaId in "idea" mode', () => {
    useUIStore.setState({ sidebarFilter: { kind: 'idea', ideaId: 'idea-1', title: 'I' } })
    render(<SessionListColumn />)
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    expect(screen.getByText('Beta')).toBeInTheDocument()
    expect(screen.getByText('Gamma')).toBeInTheDocument()
  })

  it('shows kind dropdown only in "all" mode', () => {
    const { rerender } = render(<SessionListColumn />)
    expect(screen.getByTestId('v2-session-kind-dropdown')).toBeInTheDocument()
    useUIStore.setState({ sidebarFilter: { kind: 'pinned' } })
    rerender(<SessionListColumn />)
    expect(screen.queryByTestId('v2-session-kind-dropdown')).not.toBeInTheDocument()
  })

  it('loads the selected kind when switching via the dropdown', async () => {
    useWorkspaceStore.setState({ workspacePath: '/tmp/ws' })
    const user = userEvent.setup()
    const loadFirstPage = vi
      .spyOn(useSessionListStore.getState(), 'loadFirstPage')
      .mockResolvedValue()
    render(<SessionListColumn />)

    await user.click(screen.getByTestId('v2-session-kind-dropdown'))
    await user.click(await screen.findByTestId('v2-session-kind-cron'))

    expect(loadFirstPage).toHaveBeenCalledWith(50, 'cron')
    loadFirstPage.mockRestore()
  })

  it('names the app under a session that belongs to one', () => {
    // What this slot held before was a workspace label — the workspace
    // directory's basename — and an app's checkout is `…/apps/<appId>`, so for
    // an app session it rendered the app's own uuid.
    useAppsStore.setState({ items: [mkAppRow('app-1', 'teamclu 官网')] })
    useSessionListStore.setState({
      listKind: 'app',
      rows: [mkSessionRow({ id: 's1', title: 'Alpha', app_id: 'app-1' })],
    })
    render(<SessionListColumn />)
    expect(screen.getByTestId('v2-session-row-app')).toHaveTextContent('teamclu 官网')
  })

  it('says nothing under an ordinary session', () => {
    useAppsStore.setState({ items: [mkAppRow('app-1', 'teamclu 官网')] })
    render(<SessionListColumn />)
    expect(screen.queryByTestId('v2-session-row-app')).not.toBeInTheDocument()
  })

  it('asks for the app list itself when a row claims an app', async () => {
    // Regression: this used to lean on the rail's Apps entry to have loaded it,
    // and that entry lives inside the 更多 group, which starts collapsed. On a
    // fresh launch nothing mounted it, so every app session rendered with no
    // subline until the user happened to open that group.
    useSessionListStore.setState({
      rows: [mkSessionRow({ id: 's1', title: 'Alpha', app_id: 'app-1' })],
    })
    render(<SessionListColumn />)
    await waitFor(() =>
      expect(useAppsStore.getState().load).toHaveBeenCalledWith('team-1'),
    )
  })

  it('asks for nothing when no session belongs to an app', () => {
    render(<SessionListColumn />)
    expect(useAppsStore.getState().load).not.toHaveBeenCalled()
  })

  it('asks for nothing when the build has no Apps surface', () => {
    features.apps = false
    useSessionListStore.setState({
      rows: [mkSessionRow({ id: 's1', title: 'Alpha', app_id: 'app-1' })],
    })
    try {
      render(<SessionListColumn />)
      expect(useAppsStore.getState().load).not.toHaveBeenCalled()
    } finally {
      features.apps = true
    }
  })

  it('draws nothing when the app list has not arrived', () => {
    // The rail's Apps entry loads it; with Apps off for the build it never
    // does, and an id we cannot name is worth less than silence.
    useAppsStore.setState({ items: [] })
    useSessionListStore.setState({
      rows: [mkSessionRow({ id: 's1', title: 'Alpha', app_id: 'app-1' })],
    })
    render(<SessionListColumn />)
    expect(screen.queryByTestId('v2-session-row-app')).not.toBeInTheDocument()
  })

  it('windows the list (virtualizes) when there are many sessions', () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      mkSessionRow({
        id: `s${i}`,
        title: `Session ${i}`,
        idea_id: null,
        // distinct timestamps so ordering is stable
        last_message_at: `2026-05-17T08:${String(i % 60).padStart(2, '0')}:00.000Z`,
      }),
    )
    useSessionListStore.setState({ rows: many, pinnedSessionIds: [], loading: false })
    const { container } = render(<SessionListColumn />)

    // The virtualized container is mounted instead of the plain list.
    expect(screen.getByTestId('v2-session-list-virtual')).toBeInTheDocument()
    // Windowing: the full set of 60 rows is never mounted at once. (jsdom has
    // no layout, so the virtualizer reports a 0-height viewport and mounts only
    // its overscan window — the point is that it is far fewer than 60.)
    expect(screen.queryAllByTestId('v2-session-row').length).toBeLessThan(60)
    // Virtual rows render <li> outside <SidebarMenu>; suppress default bullets.
    for (const li of container.querySelectorAll('[data-testid="v2-session-list-virtual"] li')) {
      expect(li).toHaveClass('list-none')
    }
  })

  it('renders an inline close button when onDismiss is provided', () => {
    const onDismiss = vi.fn()
    render(<SessionListColumn onDismiss={onDismiss} />)

    const close = screen.getByRole('button', { name: /关闭|Close/ })
    close.click()
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('dismisses the sheet when a session row is selected', () => {
    const onDismiss = vi.fn()
    const switchToSession = vi.spyOn(useUIStore.getState(), 'switchToSession').mockResolvedValue()
    render(<SessionListColumn onDismiss={onDismiss} />)

    const title = screen.getAllByTestId('v2-session-row-title').find((el) => el.textContent === 'Alpha')
    expect(title).toBeTruthy()
    fireEvent.click(title!)
    expect(switchToSession).toHaveBeenCalledWith('s1')
    expect(onDismiss).toHaveBeenCalledTimes(1)
    switchToSession.mockRestore()
  })

  it('selects a session when clicking dead-zone areas of the card (time / padding)', () => {
    const switchToSession = vi.spyOn(useUIStore.getState(), 'switchToSession').mockResolvedValue()
    render(<SessionListColumn />)

    const row = screen.getAllByTestId('v2-session-row').find((el) => el.getAttribute('data-session-id') === 's2')
    expect(row).toBeTruthy()
    // Click the capsule itself (padding / non-title regions) — previously a dead zone.
    fireEvent.click(row!)
    expect(switchToSession).toHaveBeenCalledWith('s2')
    switchToSession.mockRestore()
  })

  it('creates a session directly from the new chat button in embed mode', async () => {
    useUIStore.setState({ embedMode: true })
    const onDismiss = vi.fn()
    render(<SessionListColumn onDismiss={onDismiss} />)

    const newChat = screen.getByRole('button', { name: /New Chat|新聊天/ })
    newChat.click()

    await vi.waitFor(() => {
      expect(createQuickSession).toHaveBeenCalledTimes(1)
      expect(onDismiss).toHaveBeenCalledTimes(1)
    })
  })

  it('enables search and hides kind dropdown in embed mode without a local workspace', () => {
    useUIStore.setState({ embedMode: true })
    useWorkspaceStore.setState({ workspacePath: null })
    render(<SessionListColumn onDismiss={() => {}} />)

    expect(screen.getByRole('button', { name: /Search|搜索/ })).not.toBeDisabled()
    expect(screen.queryByTestId('v2-session-kind-dropdown')).not.toBeInTheDocument()
  })

  it('enters batch select mode and archives selected sessions', async () => {
    const archiveSession = vi.fn(async (id: string) => {
      const rows = useSessionListStore.getState().rows.filter((r) => r.id !== id)
      useSessionListStore.setState({ rows })
    })
    useUIStore.setState({ embedMode: true })
    useWorkspaceStore.setState({ workspacePath: '/tmp/ws' })
    useSessionListStore.setState({
      rows: [
        mkSessionRow({ id: 's1', title: 'Alpha', idea_id: null }),
        mkSessionRow({ id: 's2', title: 'Beta', idea_id: 'idea-1' }),
        mkSessionRow({ id: 's3', title: 'Gamma', idea_id: 'idea-1' }),
      ],
      loading: false,
    })
    useSessionStore.setState({
      ...useSessionStore.getState(),
      archiveSession,
    } as any)

    render(<SessionListColumn onDismiss={() => {}} />)

    expect(screen.getByText('Alpha')).toBeInTheDocument()
    const toggle = screen.getByTestId('v2-session-batch-toggle')
    expect(toggle).not.toBeDisabled()
    fireEvent.click(toggle)

    await vi.waitFor(() => {
      expect(toggle).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByTestId('v2-session-batch-bar')).toBeInTheDocument()
    })
    expect(screen.getByTestId('v2-session-batch-footer')).toBeInTheDocument()
    expect(screen.getAllByTestId('v2-session-row-checkbox')).toHaveLength(3)

    // Idle actions hide while selecting; batch toggle stays.
    expect(screen.queryByRole('button', { name: /Search|搜索/ })).not.toBeInTheDocument()

    fireEvent.click(screen.getByText('Alpha'))
    fireEvent.click(screen.getByText('Gamma'))
    expect(screen.getByTestId('v2-session-batch-archive')).toHaveTextContent(/归档 2|Archive 2/)

    fireEvent.click(screen.getByTestId('v2-session-batch-archive'))
    expect(screen.getByTestId('v2-session-batch-archive-confirm')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('v2-session-batch-archive-confirm'))

    await vi.waitFor(() => {
      expect(archiveSession).toHaveBeenCalledTimes(2)
      expect(archiveSession).toHaveBeenCalledWith('s1')
      expect(archiveSession).toHaveBeenCalledWith('s3')
    })
    await vi.waitFor(() => {
      expect(screen.queryByTestId('v2-session-batch-bar')).not.toBeInTheDocument()
    })
  })

  it('keeps failed sessions selected when batch archive partially fails', async () => {
    const archiveSession = vi.fn(async (id: string) => {
      if (id === 's3') return // simulate failure — row stays
      const rows = useSessionListStore.getState().rows.filter((r) => r.id !== id)
      useSessionListStore.setState({ rows })
    })
    useUIStore.setState({ embedMode: true })
    useWorkspaceStore.setState({ workspacePath: '/tmp/ws' })
    useSessionListStore.setState({
      rows: [
        mkSessionRow({ id: 's1', title: 'Alpha', idea_id: null }),
        mkSessionRow({ id: 's2', title: 'Beta', idea_id: 'idea-1' }),
        mkSessionRow({ id: 's3', title: 'Gamma', idea_id: 'idea-1' }),
      ],
      loading: false,
    })
    useSessionStore.setState({
      ...useSessionStore.getState(),
      archiveSession,
    } as any)

    render(<SessionListColumn onDismiss={() => {}} />)
    fireEvent.click(screen.getByTestId('v2-session-batch-toggle'))
    await vi.waitFor(() => {
      expect(screen.getByTestId('v2-session-batch-bar')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('Alpha'))
    fireEvent.click(screen.getByText('Gamma'))
    fireEvent.click(screen.getByTestId('v2-session-batch-archive'))
    fireEvent.click(screen.getByTestId('v2-session-batch-archive-confirm'))

    await vi.waitFor(() => {
      expect(screen.getByTestId('v2-session-batch-bar')).toBeInTheDocument()
      expect(screen.getByTestId('v2-session-batch-archive')).toHaveTextContent(/归档 1|Archive 1/)
    })
  })

  it('keeps the normal header actions when not batch-selecting', () => {
    useUIStore.setState({ embedMode: true })
    render(<SessionListColumn onDismiss={() => {}} />)

    expect(screen.getByTestId('v2-session-batch-toggle')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Search|搜索/ })).toBeInTheDocument()
    expect(screen.queryByTestId('v2-session-batch-bar')).not.toBeInTheDocument()
    expect(screen.queryByTestId('v2-session-row-checkbox')).not.toBeInTheDocument()
  })

  it('surfaces live agent activity, replaces preview with status summary, and filters running sessions', async () => {
    useSessionListStore.setState({
      listKind: 'regular',
      rows: [
        mkSessionRow({ id: 's1', title: 'Alpha', has_unread: false }),
        mkSessionRow({ id: 's2', title: 'Beta', has_unread: false }),
      ],
      // Unvisited foreign kind tracked via sessionKindById (not present in `rows`).
      sessionKindById: {
        s1: 'regular',
        s2: 'regular',
        's-cron-bg': 'cron',
      },
    })
    useSessionParticipantStore.setState({
      participantsBySession: {
        s1: [
          { actorId: 'member-1', displayName: 'Me', isAgent: false },
          { actorId: 'agent-1', displayName: 'Coder', isAgent: true },
          { actorId: 'member-2', displayName: 'Teammate', isAgent: false },
        ],
      },
    })
    useActorPresenceStore.getState().upsert('agent-1', {
      online: true,
      displayName: 'Coder',
      lastUpdated: Date.now(),
    })
    useRuntimeStateStore.getState().upsert(
      'agent-1::s1',
      'agent-1',
      create(RuntimeInfoSchema, { runtimeId: 's1', status: AgentStatus.ACTIVE }),
    )
    useRuntimeStateStore.getState().upsert(
      'agent-1::s-cron-bg',
      'agent-1',
      create(RuntimeInfoSchema, { runtimeId: 's-cron-bg', status: AgentStatus.ACTIVE }),
    )
    useV2StreamingStore.getState().pushToolUse('s1', 'agent-1', {
      toolId: 'tc-1',
      toolName: 'bash',
      description: 'run tests',
      params: {},
    })

    render(<SessionListColumn />)

    // Active row shows pulsing badge, live tool summary, and working avatar highlight.
    const alphaRow = screen.getAllByTestId('v2-session-row').find((el) => el.getAttribute('data-session-id') === 's1')!
    expect(alphaRow).toHaveAttribute('data-activity-state', 'running')
    expect(within(alphaRow).getByTestId('v2-session-activity-badge')).toHaveAttribute('data-phase', 'tool')
    expect(within(alphaRow).getByTestId('v2-session-row-activity-summary')).toHaveTextContent(/Bash/)
    expect(alphaRow.querySelector('[data-working="true"]')).toBeTruthy()

    // Another kind (cron) has an active session → green corner dot on the kind switcher.
    expect(screen.getByTestId('v2-session-kind-other-active')).toBeInTheDocument()

    // Top running filter bar appears and filters list down to active sessions only.
    const filterBtn = screen.getByTestId('v2-session-active-filter')
    expect(filterBtn).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('Beta')).toBeInTheDocument()

    fireEvent.click(filterBtn)
    expect(filterBtn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(screen.queryByText('Beta')).not.toBeInTheDocument()

    // Clicking again restores all rows.
    fireEvent.click(filterBtn)
    expect(screen.getByText('Beta')).toBeInTheDocument()

    // When active filter is on and the last running session finishes, filter auto-resets.
    fireEvent.click(filterBtn)
    expect(screen.queryByText('Beta')).not.toBeInTheDocument()
    act(() => {
      useV2StreamingStore.getState().clearActor('s1', 'agent-1')
      useRuntimeStateStore.getState().upsert(
        'agent-1::s1',
        'agent-1',
        create(RuntimeInfoSchema, { runtimeId: 's1', status: AgentStatus.IDLE }),
      )
    })
    await waitFor(() => {
      expect(screen.queryByTestId('v2-session-active-filter')).not.toBeInTheDocument()
      expect(screen.getByText('Beta')).toBeInTheDocument()
    })
  })

  it('uses question variant in the filter bar and does not mark waiting agent avatars as working', () => {
    useSessionListStore.setState({
      listKind: 'regular',
      rows: [
        mkSessionRow({ id: 's1', title: 'Alpha', has_unread: false }),
        mkSessionRow({ id: 's2', title: 'Beta', has_unread: false }),
      ],
      sessionKindById: { s1: 'regular', s2: 'regular' },
    })
    useSessionParticipantStore.setState({
      participantsBySession: {
        s1: [
          { actorId: 'member-1', displayName: 'Me', isAgent: false },
          { actorId: 'agent-1', displayName: 'Coder', isAgent: true },
          { actorId: 'member-2', displayName: 'Teammate', isAgent: false },
        ],
      },
    })
    useRuntimeStateStore.getState().upsert(
      'agent-1::s1',
      'agent-1',
      create(RuntimeInfoSchema, { runtimeId: 's1', status: AgentStatus.ACTIVE }),
      1,
    )

    render(<SessionListColumn />)

    const filterBtn = screen.getByTestId('v2-session-active-filter')
    expect(filterBtn).toHaveAttribute('data-variant', 'question')

    const alphaRow = screen.getAllByTestId('v2-session-row').find((el) => el.getAttribute('data-session-id') === 's1')!
    expect(alphaRow).toHaveAttribute('data-activity-state', 'waiting')
    expect(alphaRow.querySelector('[data-working="true"]')).toBeNull()
  })

  it('renders without SidebarProvider (uses safe sidebar defaults)', async () => {
    vi.resetModules()
    vi.doUnmock('@/components/ui/sidebar')
    const { SessionListColumn: Column } = await import('../SessionListColumn')
    expect(() => render(<Column />)).not.toThrow()
    expect(screen.getByTestId('v2-session-list-column')).toBeInTheDocument()
    vi.doMock('@/components/ui/sidebar', () => ({
      SidebarMenu: ({ children }: { children: React.ReactNode }) => <ul>{children}</ul>,
      SidebarMenuItem: ({ children }: { children: React.ReactNode }) => <li>{children}</li>,
      SidebarMenuButton: ({ children, isActive: _isActive, ...rest }: React.ComponentProps<'button'> & { isActive?: boolean }) => (
        <button {...rest}>{children}</button>
      ),
      useSidebar: () => ({ state: 'expanded', open: true, setOpen: () => {}, toggleSidebar: () => {} }),
      useSidebarSafe: () => ({ state: 'expanded', open: true, setOpen: () => {}, toggleSidebar: () => {}, openMobile: false, setOpenMobile: () => {}, isMobile: false }),
    }))
  })
})
