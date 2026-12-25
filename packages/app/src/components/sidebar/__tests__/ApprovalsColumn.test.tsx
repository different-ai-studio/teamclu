import { describe, expect, it, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: (sel: (s: unknown) => unknown) => sel({ team: { id: 'team-1' } }),
}))

const listRequests = vi.fn(async () => [
  {
    id: 'req-1',
    teamId: 'team-1',
    actionCode: 'customer.update_phone',
    actionName: '修改客户手机号',
    status: 'pending',
    params: { customerId: 'C001', phone: '13900000000' },
    beforeValues: { phone: '13800000000' },
    reason: '客户来电要求更换',
    requesterActorId: 'a-req',
    agentActorId: 'a-agent',
    sessionId: 's-1',
    decidedByActorId: null,
    decidedAt: null,
    decisionNote: null,
    executedAt: null,
    result: null,
    expiresAt: '2026-12-26T00:00:00Z',
    createdAt: '2026-12-25T00:00:00Z',
  },
])
const approve = vi.fn(async () => ({ id: 'req-1', status: 'succeeded' }))
const reject = vi.fn(async () => ({ id: 'req-1', status: 'rejected' }))

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    approvals: { listRequests, approve, reject },
  }),
}))

const { ApprovalsColumn } = await import('../ApprovalsColumn')

beforeEach(() => {
  listRequests.mockClear()
  approve.mockClear()
  reject.mockClear()
})

describe('ApprovalsColumn', () => {
  it('lists pending requests with before and after values', async () => {
    render(<ApprovalsColumn />)
    expect(await screen.findByText('修改客户手机号')).toBeInTheDocument()
    expect(screen.getByText(/13800000000/)).toBeInTheDocument()
    expect(screen.getByText(/13900000000/)).toBeInTheDocument()
  })

  it('approves a request', async () => {
    render(<ApprovalsColumn />)
    await screen.findByText('修改客户手机号')
    fireEvent.click(screen.getByText('批准并执行'))
    await waitFor(() => expect(approve).toHaveBeenCalledWith('team-1', 'req-1', undefined))
  })
})
