import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ActorsView, compareMembersByRoleThenName, memberTeamRolePill } from '../ActorsView'
import { patchActorAvatar, useActorDirectoryStore, type ActorRow } from '@/stores/actor-directory-store'
import { useActorDetailStore } from '@/stores/actor-detail-store'
import { usePinnedAgentsStore } from '@/stores/pinned-agents-store'
import { useUIStore } from '@/stores/ui'
import { useUsableAgentsStore } from '@/stores/usable-agents-store'

const listActorDirectory = vi.fn()
const listConnectedAgents = vi.fn()
vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    actors: { listActorDirectory, listConnectedAgents },
    auth: { getSession: vi.fn().mockResolvedValue({ user: { id: 'u-1' } }) },
    directory: { resolveFirstMemberActorForUser: vi.fn().mockResolvedValue({ team_id: 'team-1' }) },
  }),
}))

vi.mock('@/stores/session-list-store', () => ({
  useSessionListStore: Object.assign(
    (sel: any) => sel({ rows: [{ id: 's-1', team_id: 'team-1' }] }),
    {
      subscribe: vi.fn(() => () => {}),
      getState: vi.fn(() => ({ rows: [{ id: 's-1', team_id: 'team-1' }] })),
    },
  ),
}))

vi.mock('@/components/ui/sidebar', () => ({
  useSidebar: () => ({ state: 'expanded', sidebarState: 'expanded', open: true, setOpen: vi.fn(), openMobile: false, setOpenMobile: vi.fn(), isMobile: false, toggleSidebar: vi.fn() }),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, fallback: string) => fallback }),
}))

beforeEach(() => {
  listActorDirectory.mockReset()
  listConnectedAgents.mockReset()
  listConnectedAgents.mockResolvedValue([])
  useUsableAgentsStore.setState({ byTeam: {} })
  useActorDetailStore.setState({ actorId: null })
  useUIStore.setState({ draftPreselectedActor: null })
  usePinnedAgentsStore.setState({ teamId: null, pinnedIds: [] })
  localStorage.clear()
})

/** A gateway contact as the directory returns it: no role, no membership. */
function externalRow(id: string, name: string, source = 'wecom') {
  return {
    id,
    actor_type: 'external',
    display_name: name,
    member_status: null,
    agent_status: null,
    last_active_at: '2026-08-18T00:00:00Z',
    source,
    source_id: `${source}:${id}`,
  }
}

function mockActorsRows(rows: any[]) {
  listActorDirectory.mockResolvedValue(rows)
}

describe('ActorsView', () => {
  it('offers 权限 on the agents the member may manage, and only on those', async () => {
    listConnectedAgents.mockResolvedValue([
      { id: 'ag-managed', agent_id: 'ag-managed', permission_level: 'admin', is_owner: false, can_manage: true },
      { id: 'ag-used', agent_id: 'ag-used', permission_level: 'prompt', is_owner: false, can_manage: false },
    ])
    const agent = (id: string, name: string) => ({
      id,
      actor_type: 'agent',
      display_name: name,
      visibility: 'team',
      member_status: null,
      agent_status: 'online',
      last_active_at: null,
    })
    mockActorsRows([agent('ag-managed', 'Managed bot'), agent('ag-used', 'Used bot')])
    render(<ActorsView />)
    await waitFor(() => expect(screen.getByTestId('actor-tab-agent')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('actor-tab-agent'))
    await waitFor(() => expect(listConnectedAgents).toHaveBeenCalled())

    fireEvent.contextMenu(await screen.findByText('Managed bot'))
    expect(await screen.findByTestId('actor-access-ag-managed')).toBeInTheDocument()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('actor-access-ag-managed')).toBeNull())

    fireEvent.contextMenu(screen.getByText('Used bot'))
    await waitFor(() => expect(screen.getByRole('menu')).toBeInTheDocument())
    expect(screen.queryByTestId('actor-access-ag-used')).toBeNull()
  })

  it('renders the actor list surface with team and agent rows', async () => {
    mockActorsRows([
      {
        id: 'a-1',
        actor_type: 'member',
        display_name: 'Alice',
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      },
      {
        id: 'a-2',
        actor_type: 'agent',
        display_name: 'Reviewer',
        member_status: null,
        agent_status: 'online',
        last_active_at: null,
      },
    ])
    render(<ActorsView />)
    await waitFor(() => expect(screen.getByText('Contacts')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('Alice')).toBeInTheDocument())
    expect(screen.getByText('Member')).toBeInTheDocument()
    expect(screen.queryByText('online')).not.toBeInTheDocument()
    expect(screen.queryByText('offline')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Search')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Alice/ })).toHaveClass('hover:bg-selected')

    fireEvent.click(screen.getByTestId('actor-tab-agent'))
    expect(screen.getByText('Reviewer')).toBeInTheDocument()
    expect(screen.queryByText('Alice')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Run on another computer' })).toBeInTheDocument()
  })

  it('shows owner and admin role pills for members from roles[]', async () => {
    mockActorsRows([
      {
        id: 'a-1',
        actor_type: 'member',
        display_name: 'Owner User',
        roles: [{ id: 'r-o', code: 'owner', name: '拥有者' }],
        team_role: 'owner',
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      },
      {
        id: 'a-2',
        actor_type: 'member',
        display_name: 'Admin User',
        roles: [{ id: 'r-a', code: 'admin', name: '管理员' }],
        team_role: 'admin',
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      },
    ])

    render(<ActorsView />)

    await waitFor(() => expect(screen.getByText('Owner User')).toBeInTheDocument())
    expect(screen.getByText('Owner')).toBeInTheDocument()
    expect(screen.getByText('Admin')).toBeInTheDocument()
  })

  it('sorts members with owner and admin before regular members using roles[]', async () => {
    mockActorsRows([
      {
        id: 'm-1',
        actor_type: 'member',
        display_name: 'Zara',
        roles: [],
        team_role: null,
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      },
      {
        id: 'm-2',
        actor_type: 'member',
        display_name: 'Admin Bob',
        roles: [{ id: 'r-a', code: 'admin', name: '管理员' }],
        team_role: 'admin',
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      },
      {
        id: 'm-3',
        actor_type: 'member',
        display_name: 'Owner Ana',
        roles: [{ id: 'r-o', code: 'owner', name: '拥有者' }],
        team_role: 'owner',
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      },
      {
        id: 'm-4',
        actor_type: 'member',
        display_name: 'Alice',
        roles: [{ id: 'r-m', code: 'member', name: '成员' }],
        team_role: 'member',
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      },
    ])

    render(<ActorsView />)

    await waitFor(() => expect(screen.getByRole('button', { name: /Owner Ana/ })).toBeInTheDocument())
    const memberButtons = screen.getAllByRole('button').filter((button) =>
      ['Owner Ana', 'Admin Bob', 'Alice', 'Zara'].some((name) => button.textContent?.includes(name)),
    )

    expect(memberButtons.map((button) => button.textContent ?? '')).toEqual([
      expect.stringContaining('Owner Ana'),
      expect.stringContaining('Admin Bob'),
      expect.stringContaining('Alice'),
      expect.stringContaining('Zara'),
    ])
  })

  it('shows one kind per tab, starting on the team, with no section headers', async () => {
    mockActorsRows([
      { id: 'a-2', actor_type: 'agent', display_name: 'Zed', member_status: null, agent_status: 'online', last_active_at: null },
      { id: 'a-1', actor_type: 'member', display_name: 'Alice', member_status: 'active', agent_status: null, last_active_at: null },
      { id: 'a-3', actor_type: 'agent', display_name: 'Bob', member_status: null, agent_status: 'online', last_active_at: null },
    ])

    render(<ActorsView />)

    await waitFor(() => expect(screen.getByRole('button', { name: /Alice/ })).toBeInTheDocument())
    expect(screen.getByTestId('actor-tab-member')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('actor-tab-member')).toHaveTextContent('Team1')
    expect(screen.getByTestId('actor-tab-agent')).toHaveTextContent('Agent2')
    expect(screen.queryByTestId('actor-tab-external')).not.toBeInTheDocument()
    expect(screen.queryByText('Zed')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Filter by type', { selector: 'button' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('actor-tab-agent'))
    const agentButtons = screen.getAllByRole('button').filter((button) =>
      ['Bob', 'Zed'].some((name) => button.textContent?.includes(name)),
    )
    expect(agentButtons.map((button) => button.textContent ?? '')).toEqual([
      expect.stringContaining('Bob'),
      expect.stringContaining('Zed'),
    ])
    expect(screen.queryByText('Alice')).not.toBeInTheDocument()
  })

  it('renders empty state when no actors', async () => {
    mockActorsRows([])
    render(<ActorsView />)
    await waitFor(() => expect(screen.getByText(/no actors in this team yet/i)).toBeInTheDocument())
  })

  // A team that answers customers over WeCom gets one external actor per person
  // who ever wrote in. They used to be flattened into `member` and listed as
  // "Team", which buried the actual teammates.
  it('hides external gateway contacts from the unfiltered list', async () => {
    mockActorsRows([
      {
        id: 'a-1',
        actor_type: 'member',
        display_name: 'Alice',
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      },
      externalRow('x-1', 'wodi9vSQAAU8frf71'),
    ])

    render(<ActorsView />)

    await waitFor(() => expect(screen.getByText('Alice')).toBeInTheDocument())
    expect(screen.queryByText('wodi9vSQAAU8frf71')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(/Contacts\s*·\s*1/)
    // A tab of their own, offered only because there is one.
    expect(screen.getByTestId('actor-tab-external')).toHaveTextContent('External1')
  })

  // Clicking a row used to jump straight into a new draft session addressed to
  // that actor. The list is where you look somebody up, so it now opens the
  // profile; "Start session" is an explicit button inside it.
  it('replaces the selected contact when opening another', async () => {
    mockActorsRows([
      {
        id: 'a-1',
        actor_type: 'member',
        display_name: 'Alice',
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      },
      {
        id: 'a-2',
        actor_type: 'member',
        display_name: 'Bob',
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      },
    ])

    render(<ActorsView />)

    fireEvent.click(await screen.findByRole('button', { name: /Alice/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Bob/ }))

    expect(useActorDetailStore.getState().actorId).toBe('a-2')
  })

  it('opens a member in the main-column detail pane instead of a draft session', async () => {
    mockActorsRows([
      {
        id: 'a-1',
        actor_type: 'member',
        display_name: 'Alice',
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      },
    ])

    render(<ActorsView />)

    const row = await screen.findByRole('button', { name: /Alice/ })
    fireEvent.click(row)

    expect(useActorDetailStore.getState().actorId).toBe('a-1')
    expect(useUIStore.getState().draftPreselectedActor).toBeNull()
  })

  it('opens an external contact in the detail pane too', async () => {
    mockActorsRows([externalRow('x-9', 'Kefu Wang')])

    render(<ActorsView />)

    // The row is only reachable under the external tab.
    fireEvent.click(await screen.findByTestId('actor-tab-external'))

    const row = await screen.findByRole('button', { name: /Kefu Wang/ })
    fireEvent.click(row)

    expect(useActorDetailStore.getState().actorId).toBe('x-9')
  })

  it('pins an agent from the contacts row without opening detail', async () => {
    mockActorsRows([
      {
        id: 'agent-9',
        actor_type: 'agent',
        display_name: 'Reviewer',
        member_status: null,
        agent_status: 'online',
        last_active_at: null,
      },
    ])
    render(<ActorsView />)
    fireEvent.click(await screen.findByTestId('actor-tab-agent'))
    const pin = await screen.findByTestId('actor-pin-agent-9')
    fireEvent.click(pin)
    expect(usePinnedAgentsStore.getState().pinnedIds).toEqual(['agent-9'])
    expect(useActorDetailStore.getState().actorId).toBeNull()
  })

  describe('member photos', () => {
    const PHOTO = 'https://cdn.example.test/avatars/a-1/avatar-1.jpg'

    function member(id: string, name: string, avatarUrl: string | null) {
      return {
        id,
        actor_type: 'member',
        display_name: name,
        avatar_url: avatarUrl,
        member_status: 'active',
        agent_status: null,
        last_active_at: null,
      }
    }

    function rowAvatar(name: RegExp): HTMLImageElement | null {
      return screen.getByRole('button', { name }).querySelector('img')
    }

    beforeEach(() => {
      // The directory store is a module singleton and only loads a team once.
      useActorDirectoryStore.setState({ byTeam: {}, activeTeamId: null })
    })

    it('shows a member photo, and the initial for members without one', async () => {
      mockActorsRows([member('a-1', 'Alice', PHOTO), member('a-2', 'Bob', null)])
      render(<ActorsView />)

      await waitFor(() => expect(screen.getByRole('button', { name: /Alice/ })).toBeInTheDocument())
      expect(rowAvatar(/Alice/)?.src).toBe(PHOTO)
      expect(rowAvatar(/Bob/)).toBeNull()
      expect(screen.getByRole('button', { name: /Bob/ })).toHaveTextContent(/^B/)
    })

    it('goes back to the initial when the photo fails to load', async () => {
      mockActorsRows([member('a-1', 'Alice', PHOTO)])
      render(<ActorsView />)

      await waitFor(() => expect(rowAvatar(/Alice/)).not.toBeNull())
      fireEvent.error(rowAvatar(/Alice/)!)

      expect(rowAvatar(/Alice/)).toBeNull()
      expect(screen.getByRole('button', { name: /Alice/ })).toHaveTextContent(/^A/)
    })

    it('picks up a photo saved from the profile without reloading the list', async () => {
      mockActorsRows([member('a-1', 'Alice', null)])
      render(<ActorsView />)

      await waitFor(() => expect(screen.getByRole('button', { name: /Alice/ })).toBeInTheDocument())
      expect(rowAvatar(/Alice/)).toBeNull()

      act(() => patchActorAvatar('team-1', 'a-1', PHOTO))

      expect(rowAvatar(/Alice/)?.src).toBe(PHOTO)
    })
  })
})

describe('compareMembersByRoleThenName', () => {
  it('ranks owner before admin before member from roles[], then by name', () => {
    const owner = { display_name: 'Zed', roles: [{ id: '1', code: 'owner', name: 'O' }] } as ActorRow
    const admin = { display_name: 'Amy', roles: [{ id: '2', code: 'admin', name: 'A' }] } as ActorRow
    const memberA = { display_name: 'Alice', roles: [] } as ActorRow
    const memberZ = { display_name: 'Zara', roles: [{ id: '3', code: 'member', name: 'M' }] } as ActorRow

    expect(compareMembersByRoleThenName(owner, admin)).toBeLessThan(0)
    expect(compareMembersByRoleThenName(admin, memberA)).toBeLessThan(0)
    expect(compareMembersByRoleThenName(memberA, memberZ)).toBeLessThan(0)
    expect(compareMembersByRoleThenName(admin, {
      display_name: 'Bob',
      roles: [{ id: '4', code: 'admin', name: 'A' }],
    } as ActorRow)).toBeLessThan(0)
  })

  it('falls back to team_role when roles[] is absent', () => {
    const owner = { display_name: 'Zed', team_role: 'owner' } as ActorRow
    const admin = { display_name: 'Amy', team_role: 'admin' } as ActorRow
    expect(compareMembersByRoleThenName(owner, admin)).toBeLessThan(0)
  })
})

describe('memberTeamRolePill', () => {
  it('returns owner and admin from roles[] (or legacy team_role)', () => {
    expect(memberTeamRolePill({ roles: [{ id: '1', code: 'owner', name: 'O' }] })).toBe('owner')
    expect(memberTeamRolePill({ roles: [{ id: '2', code: 'admin', name: 'A' }] })).toBe('admin')
    expect(memberTeamRolePill({ roles: [{ id: '3', code: 'member', name: 'M' }] })).toBeNull()
    expect(memberTeamRolePill({ team_role: 'owner' })).toBe('owner')
    expect(memberTeamRolePill({ team_role: 'member' })).toBeNull()
    expect(memberTeamRolePill({})).toBeNull()
  })
})
