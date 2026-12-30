import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PinnedAgentsNavSection } from '../PinnedAgentsNavSection'
import { savePinnedAgentIds } from '@/stores/pinned-agents'
import { usePinnedAgentsStore } from '@/stores/pinned-agents-store'
import { NavRailModeContext } from '@/components/sidebar/nav-rail-mode'

const createQuickSession = vi.fn(async () => ({ ok: true as const, agentDisplayName: 'Bot' }))

vi.mock('@/lib/session/create-quick-session', () => ({
  createQuickSession: (...args: unknown[]) => createQuickSession(...args),
  describeQuickSessionFailure: () => ({ title: 'x', description: 'y' }),
}))

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: (sel: (s: { team: { id: string } | null }) => unknown) =>
    sel({ team: { id: 'team-1' } }),
}))

vi.mock('@/stores/actor-directory-store', () => ({
  useActorDirectory: () => ({
    actors: [
      {
        id: 'agent-1',
        actor_type: 'agent',
        display_name: '运维小灰',
        member_status: null,
        agent_status: 'online',
        last_active_at: null,
      },
      {
        id: 'member-1',
        actor_type: 'member',
        display_name: 'Alice',
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      },
    ],
  }),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, fallback: string) => fallback }),
}))

const uiState = vi.hoisted(() => ({
  sidebarFilter: { kind: 'all' as const },
}))

vi.mock('@/stores/ui', () => ({
  useUIStore: (sel: (s: typeof uiState) => unknown) => sel(uiState),
}))

describe('PinnedAgentsNavSection', () => {
  beforeEach(() => {
    createQuickSession.mockClear()
    localStorage.clear()
    usePinnedAgentsStore.setState({ teamId: null, pinnedIds: [] })
  })

  it('renders nothing when there are no pins', () => {
    const { container } = render(
      <NavRailModeContext.Provider value="list">
        <PinnedAgentsNavSection />
      </NavRailModeContext.Provider>,
    )
    expect(container.querySelector('[data-testid="pinned-agents-nav"]')).toBeNull()
  })

  it('lists pinned agents and starts a new draft chat on click', async () => {
    savePinnedAgentIds('team-1', ['agent-1'])
    usePinnedAgentsStore.getState().hydrate('team-1')
    render(
      <NavRailModeContext.Provider value="list">
        <PinnedAgentsNavSection />
      </NavRailModeContext.Provider>,
    )
    expect(screen.getByTestId('pinned-agents-nav')).toBeInTheDocument()
    expect(screen.getByText('运维小灰')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('pinned-agent-agent-1'))
    expect(createQuickSession).toHaveBeenCalledWith({
      agentId: 'agent-1',
      displayName: '运维小灰',
      source: 'member_default',
    })
  })

  it('on the icon rail, opens a flyout and starts a new chat from it', async () => {
    const user = userEvent.setup()
    savePinnedAgentIds('team-1', ['agent-1'])
    usePinnedAgentsStore.getState().hydrate('team-1')
    render(
      <NavRailModeContext.Provider value="rail">
        <PinnedAgentsNavSection />
      </NavRailModeContext.Provider>,
    )
    const entry = screen.getByTestId('pinned-agents-rail-entry')
    expect(entry).toBeInTheDocument()
    await user.click(entry)
    expect(entry.getAttribute('aria-expanded')).toBe('true')
    await user.click(await screen.findByTestId('pinned-agent-agent-1'))
    expect(createQuickSession).toHaveBeenCalledWith({
      agentId: 'agent-1',
      displayName: '运维小灰',
      source: 'member_default',
    })
  })

  it('ignores rapid duplicate clicks while quick chat creation is pending and recovers afterward', async () => {
    let resolveFirst!: (v: { ok: true; agentDisplayName: string }) => void
    createQuickSession
      .mockImplementationOnce(() => new Promise((res) => { resolveFirst = res }))
      .mockResolvedValueOnce({ ok: true as const, agentDisplayName: 'Bot' })

    savePinnedAgentIds('team-1', ['agent-1'])
    usePinnedAgentsStore.getState().hydrate('team-1')
    render(
      <NavRailModeContext.Provider value="list">
        <PinnedAgentsNavSection />
      </NavRailModeContext.Provider>,
    )
    const btn = screen.getByTestId('pinned-agent-agent-1')
    fireEvent.click(btn)
    fireEvent.click(btn)

    expect(createQuickSession).toHaveBeenCalledTimes(1)
    expect(btn).toBeDisabled()

    resolveFirst({ ok: true, agentDisplayName: 'Bot' })
    await waitFor(() => expect(btn).not.toBeDisabled())

    fireEvent.click(btn)
    expect(createQuickSession).toHaveBeenCalledTimes(2)
  })
})
