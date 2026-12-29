import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import { NavRail } from '../NavRail'
import { useUIStore } from '@/stores/ui'
import { useSessionStore } from '@/stores/session-store'
import { useSessionListStore } from '@/stores/session-list-store'
import { useCronStore } from '@/stores/cron'
import { usePendingApprovalsStore } from '@/stores/pending-approvals-store'
import { NavRailModeContext } from '@/components/sidebar/nav-rail-mode'

const mkListRow = (id: string, title: string) => ({
  id,
  title,
  team_id: 't1',
  last_message_at: null,
  last_message_preview: null,
  mode: 'collab' as const,
  idea_id: null,
  has_unread: false,
  has_mention: false,
  created_at: '',
  updated_at: '',
})

vi.mock('@/components/sidebar/ContactsNavEntry', () => ({
  ContactsNavEntry: () => <div data-testid="contacts-nav-entry" />,
}))
vi.mock('@/components/sidebar/NewChatSplitButton', () => ({
  NewChatSplitButton: () => <div data-testid="new-chat-split" />,
}))
vi.mock('@/hooks/use-quick-chat-readiness', () => ({
  useQuickChatReadiness: () => ({
    kind: 'ready',
    target: { agentId: 'a1', displayName: 'Bot', source: 'local' },
  }),
}))
const features = vi.hoisted(() => ({ apps: true, capabilityPacks: true }))
vi.mock('@/lib/config/remote-features', () => ({
  useFeatures: () => features,
}))
vi.mock('@/components/sidebar/AppsNavSection', () => ({
  AppsNavSection: () => <div data-testid="apps-nav-section" />,
}))
vi.mock('@/components/sidebar/PinnedAgentsNavSection', () => ({
  PinnedAgentsNavSection: () => null,
}))
vi.mock('sonner', () => ({
  toast: vi.fn(),
}))

function expandMore() {
  fireEvent.click(screen.getByRole('button', { name: /更多|More/ }))
}

describe('NavRail', () => {
  beforeEach(() => {
    features.apps = true
    features.capabilityPacks = true
    useUIStore.setState({
      sidebarFilter: { kind: 'all' },
      embedMode: false,
      moreNavExpanded: false,
    })
    useSessionListStore.setState({
      rows: [mkListRow('s1', 'A'), mkListRow('s2', 'B')],
      pinnedSessionIds: [],
    })
    useCronStore.setState({
      cronSessionIds: new Set<string>(),
      showCronSessions: false,
    })
    useSessionStore.setState({ sessions: [] })
  })

  it('clicking Sessions sets filter to { kind: "all" }', () => {
    useUIStore.setState({ sidebarFilter: { kind: 'pinned' } })
    render(<NavRail />)
    fireEvent.click(screen.getByRole('button', { name: /会话/ }))
    expect(useUIStore.getState().sidebarFilter).toEqual({ kind: 'all' })
  })

  it('clicking Sessions exits the clock-only session view', () => {
    useCronStore.setState({ showCronSessions: true })
    render(<NavRail />)
    fireEvent.click(screen.getByRole('button', { name: /会话/ }))
    expect(useCronStore.getState().showCronSessions).toBe(false)
  })

  it('does not show a session count badge on the Sessions row', () => {
    render(<NavRail />)
    const sessions = screen.getByRole('button', { name: /会话|Sessions/ })
    expect(sessions).toBeInTheDocument()
    expect(sessions.textContent).not.toMatch(/\d/)
  })

  it('counts the approvals waiting for me, and shows nothing at zero', () => {
    usePendingApprovalsStore.setState({ items: [] })
    render(<NavRail />)
    expect(screen.queryByTestId('nav-approvals-count')).not.toBeInTheDocument()
    act(() => usePendingApprovalsStore.setState({ items: [{ id: 'r1' }, { id: 'r2' }] as never }))
    expect(screen.getByTestId('nav-approvals-count')).toHaveTextContent('2')
    act(() => usePendingApprovalsStore.getState().reset())
    expect(screen.queryByTestId('nav-approvals-count')).not.toBeInTheDocument()
  })

  it('shows Sessions, Contacts, Skills, Capability packs and Apps by default', () => {
    render(<NavRail />)
    expect(screen.getByRole('button', { name: /会话|Sessions/ })).toBeInTheDocument()
    expect(screen.getByTestId('contacts-nav-entry')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /技能|Skills/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /能力包|Capability packs/ })).toBeInTheDocument()
    expect(screen.getByTestId('apps-nav-section')).toBeInTheDocument()

    expect(screen.queryByRole('button', { name: /文档|Docs/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Ideas|想法/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /快捷方式|Shortcuts/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /MCP/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /密钥保险箱|Secret Vault/ })).not.toBeInTheDocument()
  })

  it('hides capability packs when the deployment turns them off', () => {
    features.capabilityPacks = false
    render(<NavRail />)
    expect(screen.queryByRole('button', { name: /能力包|Capability packs/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /技能|Skills/ })).toBeInTheDocument()
  })

  it('reveals Knowledge, Ideas, Shortcuts, MCP and 密钥保险箱 once 更多 is expanded', () => {
    render(<NavRail />)
    expandMore()
    expect(screen.getByRole('button', { name: /文档|Docs/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Ideas|想法/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /快捷方式|Shortcuts/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /MCP/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /密钥保险箱|Secret Vault/ })).toBeInTheDocument()
  })

  it('puts 知识库 first in 更多, before 想法', () => {
    render(<NavRail />)
    expandMore()
    const knowledge = screen.getByRole('button', { name: /文档|Docs/ })
    const ideas = screen.getByRole('button', { name: /Ideas|想法/ })
    expect(knowledge.compareDocumentPosition(ideas) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('auto-expands 更多 when Knowledge is already selected', () => {
    useUIStore.setState({ sidebarFilter: { kind: 'teamShare', section: 'knowledge' } })
    render(<NavRail />)
    expect(useUIStore.getState().moreNavExpanded).toBe(true)
  })

  it('clicking Shortcuts inside 更多 sets filter to { kind: "shortcuts" }', () => {
    render(<NavRail />)
    expandMore()
    fireEvent.click(screen.getByRole('button', { name: /快捷方式/ }))
    expect(useUIStore.getState().sidebarFilter).toEqual({ kind: 'shortcuts' })
  })

  it('auto-expands 更多 when one of its destinations is already selected', () => {
    useUIStore.setState({ sidebarFilter: { kind: 'shortcuts' } })
    render(<NavRail />)
    expect(screen.getByRole('button', { name: /快捷方式|Shortcuts/ })).toBeInTheDocument()
    expect(useUIStore.getState().moreNavExpanded).toBe(true)
  })

  it('hides Ideas and Shortcuts in embed (plugin) mode', () => {
    useUIStore.setState({ embedMode: true })
    render(<NavRail />)
    expandMore()
    expect(screen.queryByRole('button', { name: /Ideas|想法/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /快捷方式|Shortcuts/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /会话|Sessions/ })).toBeInTheDocument()
  })

  it('renders AppsNavSection without expanding 更多', () => {
    render(<NavRail />)
    expect(screen.getByTestId('apps-nav-section')).toBeInTheDocument()
    expect(useUIStore.getState().moreNavExpanded).toBe(false)
  })

  describe('on the collapsed rail', () => {
    const renderRail = () =>
      render(
        <NavRailModeContext.Provider value="rail">
          <NavRail />
        </NavRailModeContext.Provider>,
      )

    it('folds the 更多 destinations behind a 更多 tile', () => {
      renderRail()
      expect(screen.getByRole('button', { name: /更多|More/ })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /快捷方式|Shortcuts/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /MCP/ })).toBeNull()
    })

    it('opens them beside the rail, and picking one sets the filter', () => {
      renderRail()
      fireEvent.click(screen.getByRole('button', { name: /更多|More/ }))
      expect(screen.getByRole('button', { name: /文档|Docs/ })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /快捷方式|Shortcuts/ }))
      expect(useUIStore.getState().sidebarFilter).toEqual({ kind: 'shortcuts' })
    })
  })
})
