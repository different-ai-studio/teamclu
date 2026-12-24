/**
 * 「谁可以使用」 (#2583). One PUT carries the whole rule set, so what matters is
 * exactly what that PUT says — including the `prompt` grants the everyone view
 * hides, which are what a later switch back to restricted starts from.
 */
import * as React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { CloudApiError } from '@/lib/backend/cloud-api/http'
import type { AgentAccessPolicy } from '@/lib/backend/types'
import type { OrgRole } from '@/lib/backend/cloud-api/org-roles'

const getAgentAccessPolicy = vi.fn()
const setAgentAccessPolicy = vi.fn()
const listTeamMembersForAccess = vi.fn()
const listOrgRoles = vi.fn()
const refreshUsable = vi.fn(async () => {})

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    actors: { getAgentAccessPolicy, setAgentAccessPolicy, listTeamMembersForAccess },
    orgRoles: { list: listOrgRoles },
  }),
}))

vi.mock('@/stores/usable-agents-store', () => ({
  useUsableAgentsStore: { getState: () => ({ refresh: refreshUsable }) },
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => {
      if (typeof fallback === 'string') return fallback
      const opts = (fallback ?? {}) as Record<string, unknown>
      return (opts.defaultValue as string | undefined) ?? key
    },
  }),
}))

vi.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
    id,
    'aria-label': label,
  }: {
    checked?: boolean
    disabled?: boolean
    onCheckedChange?: (v: boolean) => void
    id?: string
    'aria-label'?: string
  }) => (
    <input
      type="checkbox"
      id={id}
      aria-label={label}
      checked={!!checked}
      disabled={disabled}
      onChange={(e) => onCheckedChange?.(e.target.checked)}
    />
  ),
}))

// A native <select> per Select, carrying the trigger's test id.
vi.mock('@/components/ui/select', async () => {
  const React = await import('react')
  const SelectTrigger = (_props: { 'data-testid'?: string; className?: string; children?: React.ReactNode }) => null
  const SelectValue = (_props: { placeholder?: string }) => null
  const SelectContent = ({ children }: { children?: React.ReactNode }) => <>{children}</>
  const SelectItem = ({ value, children }: { value: string; children?: React.ReactNode }) => (
    <option value={value}>{children}</option>
  )
  const Select = ({
    value,
    onValueChange,
    disabled,
    children,
  }: {
    value?: string
    onValueChange?: (v: string) => void
    disabled?: boolean
    children?: React.ReactNode
  }) => {
    const kids = React.Children.toArray(children) as Array<React.ReactElement<Record<string, unknown>>>
    const trigger = kids.find((k) => k.type === SelectTrigger)
    const content = kids.find((k) => k.type === SelectContent)
    return (
      <select
        data-testid={trigger?.props['data-testid'] as string | undefined}
        value={value ?? ''}
        disabled={disabled}
        onChange={(e) => onValueChange?.(e.target.value)}
      >
        <option value="" />
        {content}
      </select>
    )
  }
  return { Select, SelectTrigger, SelectValue, SelectContent, SelectItem }
})

const role = (id: string, code: string, name: string, extra: Partial<OrgRole> = {}): OrgRole => ({
  id,
  orgId: 'org-1',
  name,
  code,
  description: null,
  isSystem: ['owner', 'admin', 'member'].includes(code),
  status: 'active',
  sort: 0,
  parentRoleId: null,
  ...extra,
})

const ROLES: OrgRole[] = [
  role('r-owner', 'owner', '拥有者'),
  role('r-admin', 'admin', '管理员'),
  role('r-member', 'member', '成员'),
  role('r-sales', 'sales', '销售'),
  role('r-finance', 'finance', '财务'),
  role('r-legacy', 'legacy', '旧角色', { status: 'inactive' }),
]

const MEMBERS = [
  { id: 'owner-1', displayName: '王拥有', role: 'member' },
  { id: 'm-bob', displayName: 'Bob', role: 'member' },
  { id: 'm-carol', displayName: 'Carol', role: 'member' },
  { id: 'm-dave', displayName: 'Dave', role: 'member' },
]

function policy(overrides: Partial<AgentAccessPolicy> = {}): AgentAccessPolicy {
  return {
    agentId: 'agent-1',
    visibility: 'team',
    mode: 'restricted',
    owner: { actorId: 'owner-1', displayName: '王拥有' },
    members: [
      { actorId: 'owner-1', displayName: '王拥有', level: 'admin' },
      { actorId: 'm-bob', displayName: 'Bob', level: 'prompt' },
      { actorId: 'm-carol', displayName: 'Carol', level: 'admin' },
    ],
    roles: [{ roleId: 'r-sales', code: 'sales', name: '销售', status: 'active', level: 'prompt' }],
    canEdit: true,
    ...overrides,
  }
}

async function renderPanel() {
  const { AgentAccessPolicyPanel } = await import('../AgentAccessPolicyPanel')
  render(<AgentAccessPolicyPanel agentId="agent-1" teamId="team-1" />)
}

beforeEach(() => {
  vi.clearAllMocks()
  listOrgRoles.mockResolvedValue(ROLES)
  listTeamMembersForAccess.mockResolvedValue(MEMBERS)
  setAgentAccessPolicy.mockImplementation(async (_id: string, update: AgentAccessPolicy) => ({
    ...policy(),
    mode: update.mode,
  }))
})

describe('AgentAccessPolicyPanel', () => {
  it('restricted: fixed owner rows, every grant, and one PUT with the whole rule set', async () => {
    getAgentAccessPolicy.mockResolvedValue(policy())
    await renderPanel()

    await screen.findByTestId('agent-access-role-r-finance')
    expect(screen.getByText('团队拥有者始终可以使用')).toBeInTheDocument()
    const ownerRow = screen.getByTestId('agent-access-owner')
    expect(ownerRow).toHaveTextContent('王拥有')
    expect(ownerRow).toHaveTextContent('可管理')
    expect(within(ownerRow).queryByRole('button')).toBeNull()
    expect(screen.queryByTestId('agent-access-member-owner-1')).toBeNull()

    // Active roles other than owner and member; an inactive one only if granted.
    expect(screen.getByTestId('agent-access-role-r-admin')).toBeInTheDocument()
    expect(screen.getByTestId('agent-access-role-r-sales')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-access-role-r-owner')).toBeNull()
    expect(screen.queryByTestId('agent-access-role-r-member')).toBeNull()
    expect(screen.queryByTestId('agent-access-role-r-legacy')).toBeNull()
    expect(screen.getByRole('checkbox', { name: '销售' })).toBeChecked()

    fireEvent.click(screen.getByRole('checkbox', { name: '财务' }))
    fireEvent.change(screen.getByTestId('agent-access-role-r-finance-level'), { target: { value: 'admin' } })
    fireEvent.change(screen.getByTestId('agent-access-member-m-bob-level'), { target: { value: 'admin' } })
    fireEvent.click(screen.getByTestId('agent-access-member-m-carol-remove'))
    fireEvent.change(screen.getByTestId('agent-access-add-member'), { target: { value: 'm-dave' } })
    fireEvent.click(screen.getByTestId('agent-access-add-member-confirm'))
    expect(screen.getByTestId('agent-access-member-m-dave')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('agent-access-save'))
    await waitFor(() => expect(setAgentAccessPolicy).toHaveBeenCalledTimes(1))
    expect(setAgentAccessPolicy).toHaveBeenCalledWith('agent-1', {
      mode: 'restricted',
      members: [
        { actorId: 'm-bob', level: 'admin' },
        { actorId: 'm-dave', level: 'prompt' },
      ],
      roles: [
        { roleId: 'r-finance', level: 'admin' },
        { roleId: 'r-sales', level: 'prompt' },
      ],
    })
    expect(refreshUsable).toHaveBeenCalledWith('team-1')
  })

  it('everyone: lists only managers, and keeps the hidden prompt grants in the PUT', async () => {
    getAgentAccessPolicy.mockResolvedValue(
      policy({
        mode: 'everyone',
        roles: [
          { roleId: 'r-sales', code: 'sales', name: '销售', status: 'active', level: 'prompt' },
          { roleId: 'r-finance', code: 'finance', name: '财务', status: 'active', level: 'admin' },
        ],
      }),
    )
    await renderPanel()

    await screen.findByTestId('agent-access-role-r-finance')
    expect(screen.getByRole('radio', { name: '全团队可用' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByTestId('agent-access-member-m-bob')).toBeNull()
    expect(screen.getByTestId('agent-access-member-m-carol')).toHaveTextContent('可管理')
    expect(screen.getByRole('checkbox', { name: '销售' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: '财务' })).toBeChecked()
    expect(screen.queryByTestId('agent-access-role-r-finance-level')).toBeNull()

    // Checking a role here makes it a manager.
    fireEvent.click(screen.getByRole('checkbox', { name: '管理员' }))
    fireEvent.click(screen.getByTestId('agent-access-save'))
    await waitFor(() => expect(setAgentAccessPolicy).toHaveBeenCalledTimes(1))
    expect(setAgentAccessPolicy).toHaveBeenCalledWith('agent-1', {
      mode: 'everyone',
      members: [
        { actorId: 'm-bob', level: 'prompt' },
        { actorId: 'm-carol', level: 'admin' },
      ],
      roles: [
        { roleId: 'r-admin', level: 'admin' },
        { roleId: 'r-finance', level: 'admin' },
        { roleId: 'r-sales', level: 'prompt' },
      ],
    })
  })

  it('switching to restricted brings the prompt grants back into view and saves the mode', async () => {
    getAgentAccessPolicy.mockResolvedValue(policy({ mode: 'everyone' }))
    await renderPanel()
    await screen.findByTestId('agent-access-role-r-sales')
    expect(screen.queryByTestId('agent-access-member-m-bob')).toBeNull()
    expect(screen.getByTestId('agent-access-save')).toBeDisabled()

    fireEvent.click(screen.getByTestId('agent-access-mode-restricted'))
    expect(screen.getByTestId('agent-access-member-m-bob')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: '销售' })).toBeChecked()

    fireEvent.click(screen.getByTestId('agent-access-save'))
    await waitFor(() => expect(setAgentAccessPolicy).toHaveBeenCalledTimes(1))
    expect(setAgentAccessPolicy.mock.calls[0][1].mode).toBe('restricted')
  })

  it('someone who may not manage the agent sees why, and nothing to change', async () => {
    getAgentAccessPolicy.mockRejectedValue(new CloudApiError(403, 'forbidden', 'nope', null))
    await renderPanel()

    expect(await screen.findByTestId('agent-access-readonly')).toHaveTextContent(
      '只有 Agent 的拥有者和管理员能修改',
    )
    expect(screen.queryByTestId('agent-access-save')).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('a personal agent stays its owner’s: no restricted mode, no grants to edit', async () => {
    getAgentAccessPolicy.mockResolvedValue(policy({ visibility: 'personal', mode: 'everyone', members: [], roles: [] }))
    await renderPanel()

    expect(await screen.findByTestId('agent-access-personal')).toHaveTextContent('与团队共享')
    expect(screen.getByRole('radio', { name: '仅自己可用' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: '指定成员和角色' })).toBeDisabled()
    expect(screen.queryByTestId('agent-access-save')).toBeNull()
    expect(listOrgRoles).not.toHaveBeenCalled()
  })

  it('a refused save keeps the draft and says why', async () => {
    getAgentAccessPolicy.mockResolvedValue(policy())
    setAgentAccessPolicy.mockRejectedValue(new CloudApiError(400, 'validation_failed', 'm-dave is not in this team', null))
    await renderPanel()
    await screen.findByTestId('agent-access-role-r-finance')

    fireEvent.click(screen.getByRole('checkbox', { name: '财务' }))
    fireEvent.click(screen.getByTestId('agent-access-save'))

    expect(await screen.findByText('m-dave is not in this team')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: '财务' })).toBeChecked()
    expect(screen.getByTestId('agent-access-save')).not.toBeDisabled()
  })
})

describe('agent access draft helpers', () => {
  it('keeps a granted inactive role selectable and never offers owner or member', async () => {
    const { selectableAgentRoles } = await import('../AgentAccessPolicyPanel')
    const ids = selectableAgentRoles(ROLES, new Set(['r-legacy'])).map((r) => r.id)
    expect(ids).toEqual(['r-admin', 'r-sales', 'r-finance', 'r-legacy'])
  })

  it('round-trips a policy without the owner', async () => {
    const { draftFromPolicy, updateFromDraft } = await import('../AgentAccessPolicyPanel')
    expect(updateFromDraft(draftFromPolicy(policy()))).toEqual({
      mode: 'restricted',
      members: [
        { actorId: 'm-bob', level: 'prompt' },
        { actorId: 'm-carol', level: 'admin' },
      ],
      roles: [{ roleId: 'r-sales', level: 'prompt' }],
    })
  })
})
