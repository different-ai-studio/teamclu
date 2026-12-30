import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import React from 'react'

const uiStoreMocks = vi.hoisted(() => ({
  defaultNavTab: 'session',
  switchToSession: vi.fn(() => Promise.resolve()),
  openSettings: vi.fn(),
  closeSettings: vi.fn(),
}))

const workspaceStoreMocks = vi.hoisted(() => ({
  openPanel: vi.fn(),
  closePanel: vi.fn(),
  clearSelection: vi.fn(),
  setWorkspace: vi.fn(),
  workspacePath: '/workspace',
  workspaceName: 'workspace',
  isLoadingWorkspace: false,
  isPanelOpen: false,
  activeTab: 'shortcuts',
}))

const teamModeStoreMocks = vi.hoisted(() => ({
  teamModeType: null as string | null,
}))

const authStoreMocks = vi.hoisted(() => ({
  session: {
    user: {
      id: 'user-1',
      email: 'matt@example.com',
      user_metadata: { name: 'Fallback User' },
    },
  },
  signOut: vi.fn(() => Promise.resolve()),
  sendUpgradeEmailOtp: vi.fn(() => Promise.resolve()),
  verifyUpgradeEmailOtp: vi.fn(() => Promise.resolve()),
  resetUpgradeOtp: vi.fn(),
  upgradeEmail: null,
  loading: false,
  errorMessage: null,
}))

const currentTeamStoreMocks = vi.hoisted(() => ({
  team: { id: 'team-1', name: 'OpenBeta', slug: 'openbeta' },
  currentMember: {
    id: 'member-1',
    displayName: 'Matt',
    role: 'owner',
    joinedAt: '2026-05-01T00:00:00.000Z',
  },
}))

const directoryMocks = vi.hoisted(() => ({
  actors: [] as Array<{ id: string; avatar_url?: string | null }>,
}))

const sessionStoreMocks = vi.hoisted(() => ({
  sessions: [
    { id: 's1', title: 'Session One', updatedAt: new Date('2025-01-01'), messages: [] },
    { id: 's2', title: 'Session Two', updatedAt: new Date('2025-01-02'), messages: [] },
  ],
  archivedSessions: [] as unknown[],
  pinnedSessionIds: ['s1'],
  importedSessionIds: [],
  activeSessionId: 's1',
  isLoading: false,
  isLoadingArchivedSessions: false,
  archivedSessionError: null as string | null,
  isLoadingMore: false,
  hasMoreSessions: false,
  visibleSessionCount: 50,
  highlightedSessionIds: [],
  pendingPermissions: [],
  pendingQuestions: [],
  setActiveSession: vi.fn(),
  archiveSession: vi.fn(),
  updateSessionTitle: vi.fn(),
  toggleSessionPinned: vi.fn(),
  loadMoreSessions: vi.fn(),
  loadArchivedSessions: vi.fn(() => Promise.resolve()),
  openArchivedSession: vi.fn(() => Promise.resolve()),
  createSession: vi.fn(),
  removeImportedSession: vi.fn(),
  exportSession: vi.fn(),
}))

// Mock i18n
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, _opts?: Record<string, unknown>) => fallback,
  }),
}))

const platformMocks = vi.hoisted(() => ({
  isTauri: false,
  isMac: false,
}))

const sidebarMocks = vi.hoisted(() => ({
  open: false,
  isMobile: false,
}))

vi.mock('@/lib/utils', () => ({
  isTauri: () => platformMocks.isTauri,
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}))

vi.mock('@/lib/platform', () => ({
  isMacPlatform: () => platformMocks.isMac,
  isWindowsPlatform: () => !platformMocks.isMac,
}))

vi.mock('@/lib/ui/date-format', () => ({
  formatRelativeTime: (d: Date) => d.toISOString(),
}))

// Mock stores
vi.mock('@/stores/session-store', () => ({
  useSessionStore: Object.assign(
    (sel: (s: Record<string, unknown>) => unknown) =>
      sel(sessionStoreMocks as unknown as Record<string, unknown>),
    { getState: () => sessionStoreMocks },
  ),
}))

vi.mock('@/stores/ui', () => ({
  useUIStore: Object.assign(
    (sel: (s: Record<string, unknown>) => unknown) =>
      sel(uiStoreMocks as unknown as Record<string, unknown>),
    { getState: () => uiStoreMocks },
  ),
}))

vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel(workspaceStoreMocks),
}))

vi.mock('@/stores/tabs', () => ({
  useTabsStore: Object.assign(
    (sel: (s: Record<string, unknown>) => unknown) => sel({ activeTabId: null }),
    { getState: () => ({ hideAll: vi.fn() }) },
  ),
  selectActiveTab: () => null,
}))

vi.mock('@/stores/team-mode', () => ({
  useTeamModeStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel(teamModeStoreMocks as unknown as Record<string, unknown>),
}))

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel?: (s: Record<string, unknown>) => unknown) =>
    sel ? sel(authStoreMocks as unknown as Record<string, unknown>) : authStoreMocks,
}))

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel(currentTeamStoreMocks as unknown as Record<string, unknown>),
}))

vi.mock('@/stores/actor-directory-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/actor-directory-store')>()
  return {
    ...actual,
    useActorDirectory: () => ({
      actors: directoryMocks.actors,
      loading: false,
      error: false,
      teamId: 'team-1',
      refetch: vi.fn(),
    }),
  }
})

vi.mock('@/components/ui/sidebar', () => ({
  Sidebar: ({ children, ...props }: any) => <div data-testid="sidebar" {...props}>{children}</div>,
  SidebarContent: ({ children, className }: any) => (
    <div data-testid="sidebar-content" className={className}>
      {children}
    </div>
  ),
  SidebarFooter: ({ children }: any) => <div>{children}</div>,
  SidebarHeader: ({ children, className }: any) => (
    <div data-testid="sidebar-header" className={className}>
      {children}
    </div>
  ),
  useSidebar: () => ({
    toggleSidebar: vi.fn(),
    state: sidebarMocks.open ? 'expanded' : 'collapsed',
    open: sidebarMocks.open,
    isMobile: sidebarMocks.isMobile,
    hasSidebar: true,
  }),
}))

vi.mock('@/components/ui/traffic-lights', () => ({
  TrafficLights: () => null,
}))

vi.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick, ...props }: any) => (
    <button onClick={onClick} {...props}>{children}</button>
  ),
}))

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onClick }: any) => <div onClick={onClick}>{children}</div>,
  DropdownMenuLabel: ({ children }: any) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: any) => <div>{children}</div>,
}))

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: any) => <div>{children}</div>,
  TooltipContent: ({ children }: any) => <div>{children}</div>,
  TooltipTrigger: ({ children }: any) => <div>{children}</div>,
}))

vi.mock('@/components/sidebar/NavRail', () => ({
  NavRail: () => <div data-testid="nav-rail" />,
}))

vi.mock('@/components/sidebar/LocalDaemonCard', () => ({
  LocalDaemonCard: () => null,
  useLocalDaemonAgent: () => ({
    absent: false,
    actor: null,
    runtimeStatus: 'checking',
    teamId: null,
    refetch: () => {},
    defaultAgentId: null,
  }),
}))

vi.mock('@/components/sidebar/SessionListColumn', () => ({
  SessionListColumn: () => <div data-testid="session-list-column" />,
}))

import { AppSidebar } from '@/components/app-sidebar'

describe('AppSidebar', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    platformMocks.isTauri = false
    platformMocks.isMac = false
    sidebarMocks.open = false
    sidebarMocks.isMobile = false
    sessionStoreMocks.sessions = [
      { id: 's1', title: 'Session One', updatedAt: new Date('2025-01-01'), messages: [] },
      { id: 's2', title: 'Session Two', updatedAt: new Date('2025-01-02'), messages: [] },
    ]
    sessionStoreMocks.archivedSessions = []
    sessionStoreMocks.pinnedSessionIds = ['s1']
    sessionStoreMocks.activeSessionId = 's1'
    sessionStoreMocks.isLoadingArchivedSessions = false
    sessionStoreMocks.archivedSessionError = null
    sessionStoreMocks.highlightedSessionIds = []
    sessionStoreMocks.pendingPermissions = []
    sessionStoreMocks.pendingQuestions = []
    sessionStoreMocks.loadArchivedSessions = vi.fn(() => Promise.resolve())
    sessionStoreMocks.openArchivedSession = vi.fn(() => Promise.resolve())
    uiStoreMocks.defaultNavTab = 'session'
    uiStoreMocks.switchToSession = vi.fn(() => Promise.resolve())
    uiStoreMocks.openSettings = vi.fn()
    uiStoreMocks.closeSettings = vi.fn()
    workspaceStoreMocks.isPanelOpen = false
    workspaceStoreMocks.activeTab = 'shortcuts'
    workspaceStoreMocks.openPanel = vi.fn()
    workspaceStoreMocks.closePanel = vi.fn()
    teamModeStoreMocks.teamModeType = null
    authStoreMocks.session = {
      user: {
        id: 'user-1',
        email: 'matt@example.com',
        user_metadata: { name: 'Fallback User' },
      },
    }
    authStoreMocks.signOut = vi.fn(() => Promise.resolve())
    currentTeamStoreMocks.team = { id: 'team-1', name: 'OpenBeta', slug: 'openbeta' }
    currentTeamStoreMocks.currentMember = {
      id: 'member-1',
      displayName: 'Matt',
      role: 'owner',
      joinedAt: '2026-05-01T00:00:00.000Z',
    }
    directoryMocks.actors = []
  })

  it('renders sidebar container', () => {
    render(<AppSidebar />)
    expect(screen.getByTestId('sidebar')).toBeDefined()
  })

  it('renders NavRail (SessionListColumn lives outside AppSidebar)', () => {
    render(<AppSidebar />)
    expect(screen.getByTestId('nav-rail')).toBeDefined()
    // SessionListColumn is now rendered as a sibling of AppSidebar in App.tsx,
    // not inside the sidebar shell — so it's intentionally absent here.
    expect(screen.queryByTestId('session-list-column')).toBeNull()
  })

  it('does not render a bottom Knowledge entry', () => {
    render(<AppSidebar />)
    expect(screen.queryByText('Docs')).toBeNull()
  })

  it('renders settings entry with english fallback text', () => {
    render(<AppSidebar />)
    expect(screen.getByRole('button', { name: 'Settings' })).toBeDefined()
    expect(screen.queryByRole('button', { name: '设置' })).toBeNull()
  })

  it('preserves the settings footer row', () => {
    render(<AppSidebar />)
    expect(screen.getByRole('button', { name: 'Settings' })).toBeDefined()
  })

  it('does not render a footer workspace selector', () => {
    render(<AppSidebar />)
    expect(screen.queryByTestId('workspace-name')).toBeNull()
  })

  it('renders the user account menu in the footer', () => {
    render(<AppSidebar />)
    expect(screen.getAllByText('Matt').length).toBeGreaterThan(0)
    expect(screen.getByText('matt@example.com')).toBeDefined()
    expect(screen.getByText('OpenBeta')).toBeDefined()
  })

  describe('account menu avatar', () => {
    const MEMBER_PHOTO = 'https://cdn.example.test/avatars/member-1/avatar-1.jpg'
    const PROVIDER_PHOTO = 'https://lh3.example.test/provider.png'

    function triggerAvatar(): HTMLImageElement | null {
      return screen.getByTestId('sidebar-user-menu-trigger').querySelector('img')
    }

    function signInWithProviderPhoto() {
      authStoreMocks.session = {
        user: {
          id: 'user-1',
          email: 'matt@example.com',
          userMetadata: { avatar_url: PROVIDER_PHOTO },
        },
      } as unknown as typeof authStoreMocks.session
    }

    it('shows the photo set on your own contact profile', () => {
      directoryMocks.actors = [
        { id: 'someone-else', avatar_url: 'https://cdn.example.test/avatars/other.jpg' },
        { id: 'member-1', avatar_url: MEMBER_PHOTO },
      ]
      render(<AppSidebar />)
      expect(triggerAvatar()?.src).toBe(MEMBER_PHOTO)
    })

    it('prefers that photo over the sign-in provider picture', () => {
      signInWithProviderPhoto()
      directoryMocks.actors = [{ id: 'member-1', avatar_url: MEMBER_PHOTO }]
      render(<AppSidebar />)
      expect(triggerAvatar()?.src).toBe(MEMBER_PHOTO)
    })

    it('uses the sign-in provider picture when no photo is set', () => {
      signInWithProviderPhoto()
      directoryMocks.actors = [{ id: 'member-1', avatar_url: null }]
      render(<AppSidebar />)
      expect(triggerAvatar()?.src).toBe(PROVIDER_PHOTO)
    })

    it('shows the initial when there is no picture at all', () => {
      render(<AppSidebar />)
      expect(triggerAvatar()).toBeNull()
      expect(screen.getByText('M')).toBeDefined()
    })

    it('steps down to the next picture, then the initial, when one fails to load', () => {
      signInWithProviderPhoto()
      directoryMocks.actors = [{ id: 'member-1', avatar_url: MEMBER_PHOTO }]
      render(<AppSidebar />)

      fireEvent.error(triggerAvatar()!)
      expect(triggerAvatar()?.src).toBe(PROVIDER_PHOTO)

      fireEvent.error(triggerAvatar()!)
      expect(triggerAvatar()).toBeNull()
      expect(screen.getByText('M')).toBeDefined()
    })
  })

  describe('header spacing without macOS traffic lights', () => {
    it('omits the empty h-12 sidebar header in rail mode on Windows Tauri and adds compact top padding', () => {
      platformMocks.isTauri = true
      platformMocks.isMac = false
      sidebarMocks.open = false

      render(<AppSidebar />)
      expect(screen.queryByTestId('sidebar-header')).toBeNull()
      expect(screen.getByTestId('sidebar-content').className).toContain('pt-2.5')
    })

    it('keeps the h-12 sidebar header in expanded mode on Windows Tauri for the collapse toggle', () => {
      platformMocks.isTauri = true
      platformMocks.isMac = false
      sidebarMocks.open = true

      render(<AppSidebar />)
      expect(screen.getByTestId('sidebar-header')).toBeDefined()
      expect(screen.getByTestId('sidebar-content').className).not.toContain('pt-2.5')
    })

    it('keeps the h-12 sidebar header in rail mode on macOS Tauri for overlay traffic lights', () => {
      platformMocks.isTauri = true
      platformMocks.isMac = true
      sidebarMocks.open = false

      render(<AppSidebar />)
      expect(screen.getByTestId('sidebar-header')).toBeDefined()
      expect(screen.getByTestId('sidebar-content').className).not.toContain('pt-2.5')
    })
  })
})
