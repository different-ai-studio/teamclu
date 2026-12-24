import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectedAgentRow } from '@/lib/backend/types'

const listConnectedAgents = vi.fn()

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({ actors: { listConnectedAgents } }),
}))

const row = (agentId: string, extra: Partial<ConnectedAgentRow> = {}): ConnectedAgentRow => ({
  id: agentId,
  team_id: 'team-1',
  actor_type: 'agent',
  display_name: agentId,
  agent_id: agentId,
  permission_level: 'prompt',
  visibility: 'team',
  is_owner: false,
  can_manage: false,
  ...extra,
})

const agent = (id: string, visibility: string | null) => ({ id, actor_type: 'agent' as const, visibility })

describe('usable agents', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('counts prompt and admin as usable, and a view grant as not', async () => {
    const { usableAgentIds } = await import('../usable-agents-store')
    const ids = usableAgentIds([
      row('a-prompt'),
      row('a-admin', { permission_level: 'admin' }),
      row('a-view', { permission_level: 'view' }),
      row('a-owned', { permission_level: null, is_owner: true }),
    ])
    expect([...ids].sort()).toEqual(['a-admin', 'a-owned', 'a-prompt'])
  })

  it('hides only team agents the connected list left out — never a personal one', async () => {
    const { unusableTeamAgentIds } = await import('../usable-agents-store')
    const usable = new Set(['a-everyone', 'a-granted'])
    const hidden = unusableTeamAgentIds(
      [
        agent('a-everyone', 'team'),
        agent('a-granted', 'team'),
        agent('a-restricted', 'team'),
        agent('a-someone-personal', 'personal'),
        agent('a-unknown', null),
        { id: 'm-1', actor_type: 'member' as const, visibility: null },
      ],
      usable,
    )
    expect([...hidden]).toEqual(['a-restricted'])
  })

  it('hides nothing before the connected list answers', async () => {
    const { unusableTeamAgentIds } = await import('../usable-agents-store')
    expect(unusableTeamAgentIds([agent('a-restricted', 'team')], null).size).toBe(0)
  })

  it('keeps the last answer when a refresh fails', async () => {
    const { useUsableAgentsStore } = await import('../usable-agents-store')
    listConnectedAgents.mockResolvedValueOnce([row('a-1')])
    await useUsableAgentsStore.getState().refresh('team-x')
    listConnectedAgents.mockRejectedValueOnce(new Error('offline'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await useUsableAgentsStore.getState().refresh('team-x')
    expect([...(useUsableAgentsStore.getState().byTeam['team-x'].usable ?? [])]).toEqual(['a-1'])
  })

  it('records which agents the caller may manage', async () => {
    const { useUsableAgentsStore } = await import('../usable-agents-store')
    listConnectedAgents.mockResolvedValueOnce([
      row('a-managed', { can_manage: true }),
      row('a-mine', { is_owner: true }),
      row('a-other'),
    ])
    await useUsableAgentsStore.getState().refresh('team-y')
    expect([...useUsableAgentsStore.getState().byTeam['team-y'].manageable].sort()).toEqual([
      'a-managed',
      'a-mine',
    ])
  })
})

describe('canOpenAgentAccess', () => {
  it('offers 权限 on agents the list says the caller manages', async () => {
    const { canOpenAgentAccess } = await import('../usable-agents-store')
    const ctx = { currentMemberId: 'm-1', canManageTeam: false }
    expect(canOpenAgentAccess({ id: 'a-1', visibility: 'team' }, new Set(['a-1']), ctx)).toBe(true)
    expect(canOpenAgentAccess({ id: 'a-2', visibility: 'team' }, new Set(), ctx)).toBe(false)
  })

  it('lets a team owner/admin reach a restricted team agent the list does not return', async () => {
    const { canOpenAgentAccess } = await import('../usable-agents-store')
    expect(
      canOpenAgentAccess({ id: 'a-2', visibility: 'team' }, new Set(), { currentMemberId: 'm-1', canManageTeam: true }),
    ).toBe(true)
  })

  it('opens a personal agent for its owner only', async () => {
    const { canOpenAgentAccess } = await import('../usable-agents-store')
    const personal = { id: 'a-3', visibility: 'personal', owner_member_id: 'm-1' }
    expect(canOpenAgentAccess(personal, new Set(), { currentMemberId: 'm-1', canManageTeam: false })).toBe(true)
    expect(canOpenAgentAccess(personal, new Set(), { currentMemberId: 'm-2', canManageTeam: true })).toBe(false)
  })
})
