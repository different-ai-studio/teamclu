import * as React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CommandPopover } from '../CommandPopover'
import { SKILLS_CHANGED_EVENT } from '@/lib/skills/changed-event';
import { useWorkspaceRuntimeRefreshPoll } from '@/hooks/use-workspace-runtime-refresh-poll';
import { useWorkspaceRuntimeRefreshStore } from '@/stores/workspace-runtime-refresh'
import { invalidateEffectiveWorkspacePath, rememberEffectiveWorkspacePath } from '@/lib/workspace/effective-workspace'

const mocks = vi.hoisted(() => ({
  runtimeRows: [] as Array<{ runtime_id: string | null; backend_type: string | null; current_model: string | null }>,
  runtimeStates: {} as Record<string, unknown>,
  workspacePath: '/workspace/demo' as string | null,
  language: 'en',
  loadRolesSkillsWorkspaceState: vi.fn(),
  loadAllRoles: vi.fn(),
  getDaemonRuntime: vi.fn(),
}))

function PickerRefreshHarness(
  props: React.ComponentProps<typeof CommandPopover>,
) {
  useWorkspaceRuntimeRefreshPoll()
  return <CommandPopover {...props} />
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, arg1?: string | { count?: number }, arg2?: { count?: number }) => {
      if (typeof arg1 === 'string') return arg1
      const count = typeof arg1 === 'object' ? arg1?.count : arg2?.count
      if (typeof count === 'number') return `${key}:${count}`
      return key
    },
    i18n: { language: mocks.language },
  }),
}))

vi.mock('@/lib/utils', async () => {
  const actual = await vi.importActual<typeof import('@/lib/utils')>('@/lib/utils')
  return {
    ...actual,
    isTauri: () => true,
  }
})

vi.mock('@/stores/workspace', () => {
  const useWorkspaceStore = (selector: (s: { workspacePath: string | null; daemonHttpReady: boolean }) => unknown) =>
    selector({ workspacePath: mocks.workspacePath, daemonHttpReady: true })
  useWorkspaceStore.getState = () => ({ workspacePath: mocks.workspacePath, daemonHttpReady: true })
  return { useWorkspaceStore }
})

vi.mock('@/stores/runtime-state-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/runtime-state-store')>()
  const store = (selector: (s: { byRuntimeId: Record<string, unknown> }) => unknown) =>
    selector({ byRuntimeId: mocks.runtimeStates })
  store.getState = () => ({ byRuntimeId: mocks.runtimeStates })
  return { ...actual, useRuntimeStateStore: store }
})

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({}),
}))

vi.mock('@/lib/daemon/daemon-local-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/daemon/daemon-local-client')>()
  return {
    ...actual,
    getDaemonRuntime: (...args: unknown[]) => mocks.getDaemonRuntime(...args),
  }
})

vi.mock('@/lib/roles/loader', () => ({
  loadRolesSkillsWorkspaceState: (...args: unknown[]) => mocks.loadRolesSkillsWorkspaceState(...args),
  loadAllRoles: (...args: unknown[]) => mocks.loadAllRoles(...args),
}))

describe('CommandPopover', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useWorkspaceRuntimeRefreshStore.getState().stopPolling()
    useWorkspaceRuntimeRefreshStore.setState({
      workspacePath: null,
      refresh: null,
      dismissedAt: null,
    })
    mocks.getDaemonRuntime.mockResolvedValue({
      refresh: {
        status: 'clean',
        change_kinds: [],
        recommended_action: 'none',
        auto_apply_blocked_by_active_runtime: false,
        last_detected_at: '2026-08-28T08:00:00Z',
        last_error: null,
      },
    })
    mocks.runtimeRows = []
    mocks.runtimeStates = {}
    mocks.workspacePath = '/workspace/demo'
    mocks.language = 'en'
    invalidateEffectiveWorkspacePath()
    mocks.loadRolesSkillsWorkspaceState.mockResolvedValue({
      roles: [],
      skills: [],
      roleUsageBySkill: {},
      skillNamesByRole: {},
      metrics: { rolesCount: 0, skillsCount: 0, linkedSkillsCount: 0, unlinkedSkillsCount: 0 },
    })
    mocks.loadAllRoles.mockResolvedValue([])
  })

  it('shows daemon-advertised skills for the active session', async () => {
    mocks.runtimeStates = {
      // Keyed (actor, session): that is how the retain is filed.
      'agent-1::session-1': {
        daemonActorId: 'agent-1',
        lastUpdated: Date.now(),
        info: {
          availableCommands: [
            {
              name: 'superpowers/brainstorming',
              description: 'Explore intent before coding',
              inputHint: '',
            },
          ],
        },
      },
    }

    render(
      <CommandPopover
        open={true}
        activeSessionId="session-1"
        onOpenChange={vi.fn()}
        searchQuery=""
        onSelect={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('superpowers/brainstorming')).toBeInTheDocument()
    })
  })

  it('selects a daemon-advertised skill using skill token semantics when it matches a known skill', async () => {
    mocks.runtimeStates = {
      // Keyed (actor, session): that is how the retain is filed.
      'agent-1::session-1': {
        daemonActorId: 'agent-1',
        lastUpdated: Date.now(),
        info: {
          availableCommands: [
            {
              name: 'superpowers/brainstorming',
              description: 'Explore intent before coding',
              inputHint: '',
            },
          ],
        },
      },
    }
    mocks.loadRolesSkillsWorkspaceState.mockResolvedValue({
      roles: [],
      skills: [
        {
          filename: 'brainstorming',
          name: 'Brainstorming',
          invocationName: 'superpowers/brainstorming',
          description: 'Explore intent before coding',
          content: '---\ndescription: Explore intent before coding\n---\n# Brainstorming\n',
          source: 'global-agent',
          dirPath: '/Users/test/.agents/skills/superpowers',
          linkedRoles: [],
          isRoleSkill: false,
        },
      ],
      roleUsageBySkill: {},
      skillNamesByRole: {},
      metrics: { rolesCount: 0, skillsCount: 1, linkedSkillsCount: 0, unlinkedSkillsCount: 1 },
    })

    const onSelect = vi.fn()

    render(
      <CommandPopover
        open={true}
        activeSessionId="session-1"
        onOpenChange={vi.fn()}
        searchQuery=""
        onSelect={onSelect}
      />,
    )

    const item = await screen.findByText('superpowers/brainstorming')
    fireEvent.click(item)

    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'superpowers/brainstorming',
        _type: 'skill',
      }),
    )
  })

  it('treats daemon-advertised namespaced skills as skill tokens even when local skill scan is empty', async () => {
    mocks.runtimeStates = {
      // Keyed (actor, session): that is how the retain is filed.
      'agent-1::session-1': {
        daemonActorId: 'agent-1',
        lastUpdated: Date.now(),
        info: {
          availableCommands: [
            {
              name: 'superpowers/brainstorming',
              description: 'Explore intent before coding',
              inputHint: '',
            },
          ],
        },
      },
    }

    const onSelect = vi.fn()

    render(
      <CommandPopover
        open={true}
        activeSessionId="session-1"
        onOpenChange={vi.fn()}
        searchQuery=""
        onSelect={onSelect}
      />,
    )

    const item = await screen.findByText('superpowers/brainstorming')
    fireEvent.click(item)

    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'superpowers/brainstorming',
        _type: 'skill',
      }),
    )
  })

  it('dedupes duplicate scanned skills that share the same invocation name', async () => {
    mocks.loadRolesSkillsWorkspaceState.mockResolvedValue({
      roles: [],
      skills: [
        {
          filename: 'accounting-error-investigator',
          name: 'accounting-error-investigator',
          invocationName: 'accounting-error-investigator',
          description: 'Investigate accounting errors',
          content: '---\nname: accounting-error-investigator\n---\n',
          source: 'team',
          dirPath: '/workspace/demo/teamclu-team/skills',
          linkedRoles: [],
          isRoleSkill: false,
        },
        {
          filename: 'accounting-error-investigator',
          name: 'accounting-error-investigator',
          invocationName: 'accounting-error-investigator',
          description: 'Investigate accounting errors',
          content: '---\nname: accounting-error-investigator\n---\n',
          source: 'claude',
          dirPath: '/workspace/demo/.claude/skills',
          linkedRoles: [],
          isRoleSkill: false,
        },
      ],
      roleUsageBySkill: {},
      skillNamesByRole: {},
      metrics: { rolesCount: 0, skillsCount: 2, linkedSkillsCount: 0, unlinkedSkillsCount: 2 },
    })

    render(
      <CommandPopover
        open={true}
        activeSessionId={null}
        onOpenChange={vi.fn()}
        searchQuery=""
        onSelect={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('chat.commandPopover.skills:1')).toBeInTheDocument()
    })
    expect(screen.getAllByText('accounting-error-investigator')).toHaveLength(1)
  })

  it('loads skills for a new chat from the daemon default workspace when the window has no folder', async () => {
    mocks.workspacePath = null
    rememberEffectiveWorkspacePath('/home/me/TeamClu')
    mocks.loadRolesSkillsWorkspaceState.mockResolvedValue({
      roles: [],
      skills: [
        {
          filename: 'create-role',
          name: 'create-role',
          invocationName: 'create-role',
          description: 'Create a role',
          content: '---\nname: create-role\n---\n',
          source: 'global-agent',
          dirPath: '/home/me/.agents/skills',
          linkedRoles: [],
          isRoleSkill: false,
        },
      ],
      roleUsageBySkill: {},
      skillNamesByRole: {},
      metrics: { rolesCount: 0, skillsCount: 1, linkedSkillsCount: 0, unlinkedSkillsCount: 1 },
    })

    render(
      <CommandPopover
        open={true}
        activeSessionId={null}
        onOpenChange={vi.fn()}
        searchQuery=""
        onSelect={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(mocks.loadRolesSkillsWorkspaceState).toHaveBeenCalledWith('/home/me/TeamClu')
    })
    expect(await screen.findByText('create-role')).toBeInTheDocument()
  })

  it('uses .metadata title and summary when present, by UI language', async () => {
    mocks.language = 'zh-CN'
    mocks.loadRolesSkillsWorkspaceState.mockResolvedValue({
      roles: [],
      skills: [
        {
          filename: 'app-actions',
          name: 'app-actions',
          invocationName: 'app-actions',
          description: 'Use when an app page should ask the app agent to do something.',
          content: '---\nname: app-actions\ndescription: Use when an app page should ask the app agent to do something.\n---\n',
          source: 'builtin',
          dirPath: '/home/me/.agents/skills',
          linkedRoles: [],
          isRoleSkill: false,
          display: {
            title: 'App actions',
            titleZh: '应用动作',
            summary: 'Let an app page ask its agent to do work.',
            summaryZh: '页面让应用的智能体做事。',
          },
        },
      ],
      roleUsageBySkill: {},
      skillNamesByRole: {},
      metrics: { rolesCount: 0, skillsCount: 1, linkedSkillsCount: 0, unlinkedSkillsCount: 1 },
    })

    render(
      <CommandPopover
        open={true}
        activeSessionId={null}
        onOpenChange={vi.fn()}
        searchQuery=""
        onSelect={vi.fn()}
      />,
    )

    expect(await screen.findByText('应用动作')).toBeInTheDocument()
    expect(screen.getByText('页面让应用的智能体做事。')).toBeInTheDocument()
    expect(screen.queryByText('app-actions')).toBeInTheDocument()
    expect(
      screen.queryByText('Use when an app page should ask the app agent to do something.'),
    ).not.toBeInTheDocument()
  })

  it('keeps SKILL.md name and description when .metadata is absent', async () => {
    mocks.language = 'zh-CN'
    mocks.loadRolesSkillsWorkspaceState.mockResolvedValue({
      roles: [],
      skills: [
        {
          filename: 'brainstorming',
          name: 'brainstorming',
          invocationName: 'superpowers/brainstorming',
          description: 'Explore intent before coding',
          content: '---\nname: brainstorming\ndescription: Explore intent before coding\n---\n',
          source: 'global-agent',
          dirPath: '/Users/test/.agents/skills/superpowers',
          linkedRoles: [],
          isRoleSkill: false,
        },
      ],
      roleUsageBySkill: {},
      skillNamesByRole: {},
      metrics: { rolesCount: 0, skillsCount: 1, linkedSkillsCount: 0, unlinkedSkillsCount: 1 },
    })

    render(
      <CommandPopover
        open={true}
        activeSessionId={null}
        onOpenChange={vi.fn()}
        searchQuery=""
        onSelect={vi.fn()}
      />,
    )

    expect(await screen.findByText('brainstorming')).toBeInTheDocument()
    expect(screen.getByText('superpowers/brainstorming')).toBeInTheDocument()
    expect(screen.getByText('Explore intent before coding')).toBeInTheDocument()
  })

  it('hides loaded roles from the picker list', async () => {
    mocks.loadAllRoles.mockResolvedValue([
      {
        name: 'Reviewer',
        slug: 'reviewer',
        description: 'Reviews changes',
      },
    ])
    mocks.loadRolesSkillsWorkspaceState.mockResolvedValue({
      roles: [],
      skills: [
        {
          filename: 'brainstorming',
          name: 'Brainstorming',
          invocationName: 'brainstorming',
          description: 'Explore intent before coding',
          content: '---\nname: brainstorming\n---\n',
          source: 'global-agent',
          dirPath: '/home/me/.agents/skills',
          linkedRoles: [],
          isRoleSkill: false,
        },
      ],
      roleUsageBySkill: {},
      skillNamesByRole: {},
      metrics: { rolesCount: 1, skillsCount: 1, linkedSkillsCount: 0, unlinkedSkillsCount: 1 },
    })

    render(
      <CommandPopover
        open={true}
        activeSessionId={null}
        onOpenChange={vi.fn()}
        searchQuery=""
        onSelect={vi.fn()}
      />,
    )

    expect(await screen.findByText('Brainstorming')).toBeInTheDocument()
    expect(screen.queryByText('Reviewer')).not.toBeInTheDocument()
    expect(screen.queryByText('chat.commandPopover.roles:1')).not.toBeInTheDocument()
  })

  it('goes back on Escape only when opened from the plus menu', async () => {
    const onBack = vi.fn()
    const onOpenChange = vi.fn()
    render(
      <CommandPopover
        open={true}
        activeSessionId={null}
        onOpenChange={onOpenChange}
        searchQuery=""
        onSelect={vi.fn()}
        onBack={onBack}
      />,
    )

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('closes a typed picker on Escape even if the composer lost focus', async () => {
    const onOpenChange = vi.fn()
    render(
      <CommandPopover
        open={true}
        activeSessionId={null}
        onOpenChange={onOpenChange}
        searchQuery=""
        onSelect={vi.fn()}
      />,
    )

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('keeps a typed picker open when clicking outside', async () => {
    const onOpenChange = vi.fn()
    render(
      <div>
        <CommandPopover
          open={true}
          activeSessionId={null}
          onOpenChange={onOpenChange}
          searchQuery=""
          onSelect={vi.fn()}
        />
        <button type="button">outside</button>
      </div>,
    )

    fireEvent.mouseDown(screen.getByText('outside'))
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('closes the whole picker when clicking outside', async () => {
    const onOpenChange = vi.fn()
    render(
      <div>
        <CommandPopover
          open={true}
          activeSessionId={null}
          onOpenChange={onOpenChange}
          searchQuery=""
          onSelect={vi.fn()}
          onBack={vi.fn()}
        />
        <button type="button">outside</button>
      </div>,
    )

    fireEvent.mouseDown(screen.getByText('outside'))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('reloads skills once when daemon refresh timestamp changes without noteLocalRefresh', async () => {
    const noteLocalRefresh = vi.spyOn(
      useWorkspaceRuntimeRefreshStore.getState(),
      'noteLocalRefresh',
    )

    render(
      <CommandPopover
        open={true}
        activeSessionId={null}
        onOpenChange={vi.fn()}
        searchQuery=""
        onSelect={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(mocks.loadRolesSkillsWorkspaceState).toHaveBeenCalledTimes(1)
    })

    useWorkspaceRuntimeRefreshStore.setState({
      refresh: {
        status: 'pending',
        change_kinds: ['skills'],
        recommended_action: 'none',
        auto_apply_blocked_by_active_runtime: false,
        last_detected_at: '2026-08-28T07:00:00Z',
        last_error: null,
      },
    })

    await waitFor(() => {
      expect(mocks.loadRolesSkillsWorkspaceState).toHaveBeenCalledTimes(2)
    })
    expect(noteLocalRefresh).not.toHaveBeenCalled()
  })

  it('reloads skills when SKILLS_CHANGED_EVENT fires from the filesystem path', async () => {
    render(
      <CommandPopover
        open={true}
        activeSessionId={null}
        onOpenChange={vi.fn()}
        searchQuery=""
        onSelect={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(mocks.loadRolesSkillsWorkspaceState).toHaveBeenCalledTimes(1)
    })

    window.dispatchEvent(new CustomEvent(SKILLS_CHANGED_EVENT))
    await waitFor(() => {
      expect(mocks.loadRolesSkillsWorkspaceState).toHaveBeenCalledTimes(2)
    })
  })

  it('runs the global refresh hook and picker together without recursive refresh requests', async () => {
    const noteLocalRefresh = vi.spyOn(
      useWorkspaceRuntimeRefreshStore.getState(),
      'noteLocalRefresh',
    )
    const refreshNow = vi.spyOn(
      useWorkspaceRuntimeRefreshStore.getState(),
      'refreshNow',
    )

    render(
      <PickerRefreshHarness
        open={true}
        activeSessionId={null}
        onOpenChange={vi.fn()}
        searchQuery=""
        onSelect={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(mocks.loadRolesSkillsWorkspaceState.mock.calls.length).toBeGreaterThan(0)
    })
    await waitFor(() => {
      expect(refreshNow.mock.calls.length).toBeGreaterThan(0)
    })

    const baselineLoads = mocks.loadRolesSkillsWorkspaceState.mock.calls.length
    noteLocalRefresh.mockClear()
    refreshNow.mockClear()

    useWorkspaceRuntimeRefreshStore.setState({
      refresh: {
        status: 'pending',
        change_kinds: ['skills'],
        recommended_action: 'none',
        auto_apply_blocked_by_active_runtime: false,
        last_detected_at: '2026-08-28T08:05:00Z',
        last_error: null,
      },
    })

    await waitFor(() => {
      expect(mocks.loadRolesSkillsWorkspaceState.mock.calls.length).toBeGreaterThan(baselineLoads)
    })
    expect(noteLocalRefresh).not.toHaveBeenCalled()
    expect(refreshNow).not.toHaveBeenCalled()

    const loadsAfterDaemon = mocks.loadRolesSkillsWorkspaceState.mock.calls.length
    window.dispatchEvent(new CustomEvent(SKILLS_CHANGED_EVENT))
    await waitFor(() => {
      expect(noteLocalRefresh).toHaveBeenCalledTimes(1)
      expect(refreshNow).toHaveBeenCalledTimes(1)
    })
    await waitFor(() => {
      expect(mocks.loadRolesSkillsWorkspaceState.mock.calls.length).toBeGreaterThan(loadsAfterDaemon)
    })
  })
})
