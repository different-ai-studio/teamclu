import * as React from 'react'
import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

vi.mock('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}))

vi.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) => (
    <button {...props}>{children}</button>
  ),
}))

vi.mock('@/lib/config/version', () => ({
  useAppVersion: () => '2.4.1',
}))

vi.mock('@/stores/updater', () => ({
  useUpdaterStore: (selector: (state: unknown) => unknown) =>
    selector({
      update: { state: 'idle' },
      checkForUpdates: vi.fn(),
      restart: vi.fn(),
    }),
}))

vi.mock('@/lib/config/build-config', () => ({
  TEAMCLU_DIR: '.teamclu',
  appShortName: 'teamclu',
  buildConfig: {
    app: {
      name: 'TeamClu',
      shortName: 'teamclu',
    },
    features: {
      channels: true,
    },
  },
  hasAnyChannel: () => true,
}))

vi.mock('@/stores/team-mode', () => ({
  useTeamModeStore: (selector: (state: unknown) => unknown) =>
    selector({
      teamModeType: null,
    }),
}))

vi.mock('@/stores/ui', () => ({
  useUIStore: (selector: (state: unknown) => unknown) =>
    selector({
      settingsInitialSection: null,
    }),
}))

vi.mock('../section-registry', () => ({
  SettingsSectionBody: ({ section }: { section: string }) => <main data-testid="settings-section">{section}</main>,
}))

const settingsNavState = vi.hoisted(() => ({
  settingsInitialSection: 'diagnostics' as string | null,
}))

describe('Settings navigation', () => {
  it('shows Desktop, team management, and Local Agent sections without collapsing', async () => {
    const { Settings } = await import('../Settings')

    render(<Settings />)

    const desktop = screen.getByText('Desktop')
    const localAgent = screen.getByText('Local Agent')
    expect(desktop.compareDocumentPosition(localAgent) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Group labels are headings, not collapsible buttons.
    expect(screen.queryByRole('button', { name: 'Desktop' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Local Agent' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Local service' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Team Shared' })).toBeNull()

    expect(
      within(screen.getByTestId('client-subnav')).getAllByRole('button').map((button) => button.textContent),
    ).toEqual(['General', 'Shortcuts', 'Local Cache', 'Diagnostics'])
    expect(
      within(screen.getByTestId('local-agent-subnav')).getAllByRole('button').map((button) => button.textContent),
    ).toEqual([
      'General',
      'Workspace',
      'Automation',
      'Channels',
      'LLM Model',
      // 'Team LLM' is gone: the team gateway is now a pinned card inside the
      // LLM Model pane, not a section of its own.
      'Knowledge Access',
      'Prompt',
      // 'Knowledge Base' is gone: it configured the RAG index, which no
      // longer exists.
      'Dependencies',
    ])
  })

  it('hides the platform operator group from everyone else', async () => {
    // The nav is the only place this check lives on the client; the endpoints
    // behind the section enforce it again on the server.
    vi.resetModules()
    vi.doMock('@/lib/admin/platform-operator', () => ({
      usePlatformOperator: () => ({ loading: false, operator: false, userId: 'user-1' }),
    }))
    const { Settings } = await import('../Settings')

    render(<Settings />)

    expect(screen.queryByRole('button', { name: '平台运营' })).toBeNull()
    expect(screen.queryByText('平台运营')).toBeNull()
    vi.doUnmock('@/lib/admin/platform-operator')
  })

  it('shows the platform operator group to an operator', async () => {
    vi.resetModules()
    vi.doMock('@/lib/admin/platform-operator', () => ({
      usePlatformOperator: () => ({ loading: false, operator: true, userId: 'op-1' }),
    }))
    const { Settings } = await import('../Settings')

    render(<Settings />)

    expect(screen.getByText('平台运营')).toBeInTheDocument()
    expect(
      within(screen.getByTestId('operator-subnav')).getAllByRole('button').map((b) => b.textContent),
    ).toEqual(['Orgs', 'Credits', 'Provider Keys'])
    vi.doUnmock('@/lib/admin/platform-operator')
  })

  it('daemonGeneral deep link keeps Desktop and Local Agent visible', async () => {
    vi.resetModules()
    vi.doMock('@/stores/ui', () => ({
      useUIStore: (selector: (state: unknown) => unknown) =>
        selector({ settingsInitialSection: 'daemonGeneral' }),
    }))
    const { Settings } = await import('../Settings')

    render(<Settings />)

    expect(screen.getByText('Desktop')).toBeInTheDocument()
    expect(screen.getByText('Local Agent')).toBeInTheDocument()
    expect(screen.queryByText('Local service')).toBeNull()

    const localAgentSubnav = screen.getByTestId('local-agent-subnav')
    expect(
      within(localAgentSubnav).getAllByRole('button').map((button) => button.textContent),
    ).toContain('General')
    expect(within(localAgentSubnav).getByRole('button', { name: 'General' })).toHaveClass('bg-selected')

    expect(screen.getByTestId('settings-section')).toHaveTextContent('daemonGeneral')
    vi.doUnmock('@/stores/ui')
  })

  it('follows settingsInitialSection updates while already open', async () => {
    settingsNavState.settingsInitialSection = 'diagnostics'

    vi.resetModules()
    vi.doMock('@/stores/ui', () => ({
      useUIStore: (selector: (state: unknown) => unknown) =>
        selector({ settingsInitialSection: settingsNavState.settingsInitialSection }),
    }))
    const { Settings } = await import('../Settings')

    const { rerender } = render(<Settings />)
    expect(screen.getByTestId('settings-section')).toHaveTextContent('diagnostics')

    settingsNavState.settingsInitialSection = 'general'
    rerender(<Settings />)
    expect(screen.getByTestId('settings-section')).toHaveTextContent('general')

    vi.doUnmock('@/stores/ui')
  })

  it('团队管理 group lists billing, tokenUsage, leaderboard, teamRoles, approvalActions; Desktop no longer has them', async () => {
    vi.resetModules()
    vi.doMock('@/stores/ui', () => ({
      useUIStore: (selector: (state: unknown) => unknown) =>
        selector({ settingsInitialSection: null }),
    }))
    const { Settings } = await import('../Settings')

    render(<Settings />)

    expect(screen.getByText('团队管理')).toBeInTheDocument()

    const clientSubnav = screen.getByTestId('client-subnav')
    const clientLabels = within(clientSubnav).getAllByRole('button').map((b) => b.textContent)
    expect(clientLabels).not.toContain('Billing')
    expect(clientLabels).not.toContain('Token Usage')
    expect(clientLabels).not.toContain('组织角色')

    const teamSubnav = screen.getByTestId('team-management-subnav')
    expect(
      within(teamSubnav).getAllByRole('button').map((button) => button.textContent),
    ).toEqual(['Billing', 'Token Usage', 'Leaderboard', '组织角色', '审批动作'])

    vi.doUnmock('@/stores/ui')
  })

  it('hides the Local Agent group and puts the install card in the menu when no local agent is installed', async () => {
    vi.resetModules()
    vi.doMock('@/stores/ui', () => ({
      useUIStore: (selector: (state: unknown) => unknown) =>
        selector({ settingsInitialSection: 'daemonGeneral' }),
    }))
    const { useCurrentTeamStore } = await import('@/stores/current-team')
    const { useLocalAgentInstallStore } = await import('@/stores/local-agent-install')
    useCurrentTeamStore.setState({
      team: { id: 'team-absent', name: 'Team', slug: 'team' },
    })
    useLocalAgentInstallStore.setState({
      byTeam: {
        'team-absent': { status: 'absent', agentId: null, displayName: null },
      },
    })

    try {
      const { Settings } = await import('../Settings')
      render(<Settings />)

      expect(screen.queryByText('Local service')).toBeNull()
      expect(screen.queryByText('Local Agent')).toBeNull()
      expect(screen.getByText('Desktop')).toBeInTheDocument()
      expect(screen.getByText('Local agent is not installed')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Install' })).toBeInTheDocument()
      expect(screen.getByTestId('settings-section')).toHaveTextContent('general')
      expect(screen.getByTestId('settings-section')).not.toHaveTextContent('daemonGeneral')
    } finally {
      useCurrentTeamStore.setState({ team: null })
      useLocalAgentInstallStore.setState({ byTeam: {} })
      vi.doUnmock('@/stores/ui')
    }
  })
})
