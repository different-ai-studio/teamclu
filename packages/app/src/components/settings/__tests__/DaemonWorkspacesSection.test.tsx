import * as React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

// Task 13 regression: adding a workspace must go through createDaemonWorkspace
// (POST /v1/workspaces) as the sole writer of workspace path/UUID. It must NOT
// also call the daemon `addWorkspace` RPC for the same user action — that RPC
// no longer writes a local store (Task 11) and would be a redundant duplicate
// write of the same (teamId, path) row.

const createDaemonWorkspace = vi.hoisted(() => vi.fn(async (input: { teamId: string; agentId: string; name: string; path: string }) => ({
  id: 'ws-new',
  teamId: input.teamId,
  agentId: input.agentId,
  createdByMemberId: null,
  name: input.name,
  path: input.path,
  archived: false,
  createdAt: '',
  updatedAt: '',
})))
const listDaemonWorkspaces = vi.hoisted(() => vi.fn(async () => []))
const getCurrentDaemonWorkspaceAgent = vi.hoisted(() =>
  vi.fn(async () => ({
    id: 'agent-1',
    displayName: 'Local Agent',
    agentTypes: [],
    defaultAgentType: null,
    defaultWorkspaceId: 'ws-new',
    status: null,
    lastActiveAt: null,
  })),
)
const setAgentDefaultWorkspace = vi.hoisted(() => vi.fn(async () => {}))
const updateDaemonWorkspace = vi.hoisted(() => vi.fn(async () => ({})))

// Spy that stands in for the daemon RPC module. If any code path still imports
// and calls `addWorkspace` from teamclu-rpc during the create flow, this spy
// will be invoked and the regression assertion below will fail.
const rpcAddWorkspace = vi.hoisted(() => vi.fn(async () => ({ accepted: true })))

const toastInfo = vi.hoisted(() => vi.fn())
const dialogOpen = vi.fn()
vi.mock('@/lib/workspace/safe-open-dialog', () => ({ safeOpenDialog: (...a: unknown[]) => dialogOpen(...a) }))

vi.mock('@/lib/daemon/teamclu-rpc', () => ({
  addWorkspace: rpcAddWorkspace,
}))

vi.mock('@/lib/daemon/daemon-workspaces', () => ({
  createDaemonWorkspace,
  listDaemonWorkspaces,
  getCurrentDaemonWorkspaceAgent,
  setAgentDefaultWorkspace,
  updateDaemonWorkspace,
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallbackOrOptions?: string | Record<string, unknown>) => {
      if (typeof fallbackOrOptions === 'string') return fallbackOrOptions
      return key
    },
  }),
}))

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({ team: { id: 'team-1' }, currentMember: { id: 'member-1' } }),
}))

const setWorkspace = vi.hoisted(() => vi.fn(async () => {}))
const workspaceState = vi.hoisted(() => ({ workspacePath: null as string | null }))
vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: Object.assign(
    (sel: (s: Record<string, unknown>) => unknown) => sel(workspaceState),
    { getState: () => ({ setWorkspace }) },
  ),
}))

vi.mock('@/stores/session-utils', () => ({
  workspacePathsMatch: (a: string, b: string) => a === b,
}))

vi.mock('@/lib/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), info: toastInfo, warning: vi.fn(), error: vi.fn() },
}))

vi.mock('../shared', () => ({
  SectionHeader: () => <div />,
  SettingCard: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}))
// Radix renders into a portal and needs pointer APIs jsdom lacks; a plain
// conditional stand-in is enough to drive the confirm step.
vi.mock('@/components/ui/alert-dialog', () => ({
  AlertDialog: ({ open, children }: any) => (open ? <div role="alertdialog">{children}</div> : null),
  AlertDialogContent: ({ children }: any) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: any) => <div>{children}</div>,
  AlertDialogFooter: ({ children }: any) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: any) => <h2>{children}</h2>,
  AlertDialogDescription: ({ children }: any) => <p>{children}</p>,
  AlertDialogCancel: ({ children }: any) => <button>{children}</button>,
  AlertDialogAction: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}))
vi.mock('@/components/ui/input', () => ({
  Input: (props: any) => <input {...props} />,
}))
vi.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({ checked, onCheckedChange, id }: any) => (
    <input
      type="checkbox"
      id={id}
      checked={checked}
      onChange={(e) => onCheckedChange(e.currentTarget.checked)}
    />
  ),
}))

import { DaemonWorkspacesSection } from '../DaemonWorkspacesSection'

describe('DaemonWorkspacesSection', () => {
  beforeEach(() => {
    // mockClear alone leaves queued mockResolvedValueOnce values from a prior
    // test, so a cancelled-picker case could hand its `null` to the next one.
    dialogOpen.mockReset()
    listDaemonWorkspaces.mockClear()
    createDaemonWorkspace.mockClear()
    rpcAddWorkspace.mockClear()
    setAgentDefaultWorkspace.mockClear()
    setWorkspace.mockClear()
    updateDaemonWorkspace.mockClear()
    toastInfo.mockClear()
    listDaemonWorkspaces.mockResolvedValue([])
    workspaceState.workspacePath = null
  })

  it('adding a workspace picks a directory, then calls createDaemonWorkspace only', async () => {
    dialogOpen.mockResolvedValueOnce('/Users/me/my-project')
    render(<DaemonWorkspacesSection />)

    const addButton = await screen.findByRole('button', { name: /Add Workspace/i })
    fireEvent.click(addButton)

    await waitFor(() => expect(createDaemonWorkspace).toHaveBeenCalledTimes(1))
    expect(createDaemonWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: 'team-1', agentId: 'agent-1', path: '/Users/me/my-project' }),
    )
    // Name comes from the path — there is no field left to type it into.
    expect(createDaemonWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'my-project' }),
    )

    // The regression under test: no daemon RPC round-trip for the same action.
    expect(rpcAddWorkspace).not.toHaveBeenCalled()
  })

  const workspaceRow = (id: string, path: string, archived: boolean) => ({
    id,
    teamId: 'team-1',
    agentId: 'agent-1',
    createdByMemberId: null,
    name: path.split('/').pop()!,
    path,
    archived,
    createdAt: '',
    updatedAt: '',
  })
  const pickFolder = async (rows: ReturnType<typeof workspaceRow>[], picked: string) => {
    listDaemonWorkspaces.mockResolvedValue(rows as never)
    dialogOpen.mockResolvedValueOnce(picked)
    render(<DaemonWorkspacesSection />)
    await screen.findByText(rows[0].path)
    fireEvent.click(screen.getByRole('button', { name: /Add Workspace/i }))
  }

  // The cloud stores `/`; the Windows picker answers `\\`.
  it('says so when the folder is registered already, whichever way it is spelled', async () => {
    await pickFolder([workspaceRow('ws-a', 'C:/Users/me/app', false)], 'C:\\Users\\me\\app')

    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1))
    expect(createDaemonWorkspace).not.toHaveBeenCalled()
  })

  it('adding an archived folder registers it again, which restores it', async () => {
    await pickFolder(
      [workspaceRow('ws-a', '/Users/me/app', true), workspaceRow('ws-b', '/Users/me/other', false)],
      '/Users/me/app',
    )

    await waitFor(() => expect(createDaemonWorkspace).toHaveBeenCalledTimes(1))
    expect(toastInfo).not.toHaveBeenCalled()
    // A live workspace remains, so the default is left alone.
    await waitFor(() => expect(listDaemonWorkspaces.mock.calls.length).toBeGreaterThan(1))
    expect(setAgentDefaultWorkspace).not.toHaveBeenCalled()
  })

  it('makes the new folder the default when every other workspace is archived', async () => {
    await pickFolder([workspaceRow('ws-a', '/Users/me/old', true)], '/Users/me/new')

    await waitFor(() =>
      expect(setAgentDefaultWorkspace).toHaveBeenCalledWith('agent-1', 'ws-new', { workspacePath: '/Users/me/new' }),
    )
  })

  it('cancelling the directory picker registers nothing', async () => {
    dialogOpen.mockResolvedValueOnce(null)
    render(<DaemonWorkspacesSection />)

    fireEvent.click(await screen.findByRole('button', { name: /Add Workspace/i }))

    await waitFor(() => expect(dialogOpen).toHaveBeenCalled())
    expect(createDaemonWorkspace).not.toHaveBeenCalled()
  })

  // The sidebar's workspace list used to be the only way to point the desktop
  // at a folder by hand. It is gone, so this is the replacement — without it a
  // session whose workspace binding cannot be resolved leaves the file tree
  // stuck on "agent has not started" with no way to correct it.
  it('offers no open action for the workspace already open', async () => {
    workspaceState.workspacePath = '/Users/me/other'
    listDaemonWorkspaces.mockResolvedValue([
      {
        id: 'ws-a',
        teamId: 'team-1',
        agentId: 'agent-1',
        createdByMemberId: null,
        name: 'other',
        path: '/Users/me/other',
        archived: false,
        createdAt: '',
        updatedAt: '',
      },
    ] as never)

    render(<DaemonWorkspacesSection />)

    await screen.findByText('other')
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
  })

  // Archiving a workspace archives its sessions too; it used to happen on one
  // click with nothing said, and a customer read it as lost chat history.
  it('archiving a workspace asks first and says its sessions go with it', async () => {
    listDaemonWorkspaces.mockResolvedValue([
      {
        id: 'ws-new',
        teamId: 'team-1',
        agentId: 'agent-1',
        createdByMemberId: null,
        name: 'TeamClu',
        path: 'C:/Users/me/TeamClu',
        archived: false,
        createdAt: '',
        updatedAt: '',
      },
    ] as never)

    render(<DaemonWorkspacesSection />)

    fireEvent.click(await screen.findByRole('button', { name: /Archive/ }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toMatch(/Restoring the workspace/)
    expect(updateDaemonWorkspace).not.toHaveBeenCalled()

    const confirm = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Archive')!
    fireEvent.click(confirm)

    await waitFor(() =>
      expect(updateDaemonWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: 'ws-new', archived: true }),
      ),
    )
  })
})
