import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: (sel: (s: unknown) => unknown) => sel({ team: { id: 'team-1' } }),
}))

vi.mock('@/hooks/use-actor-display-name', () => ({
  useActorDisplayName: (id: string | null) =>
    ({ 'a-req': '小李', 'a-agent': '客服助手' })[id ?? ''] ?? (id ?? '').slice(0, 8),
}))

vi.mock('@/lib/approvals/announce', () => ({
  announceNewApprovals: vi.fn(async () => {}),
  trackApprovalsListOpen: () => () => {},
}))

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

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
const approve = vi.fn(async (): Promise<Record<string, unknown>> => ({ id: 'req-1', status: 'succeeded' }))
const reject = vi.fn(async () => ({ id: 'req-1', status: 'rejected' }))

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    approvals: { listRequests, approve, reject },
  }),
}))

const { ApprovalsColumn } = await import('../ApprovalsColumn')
const { usePendingApprovalsStore } = await import('@/stores/pending-approvals-store')

beforeEach(() => {
  usePendingApprovalsStore.getState().reset()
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

  it('shows who asked, through which agent, and when it lapses', async () => {
    render(<ApprovalsColumn />)
    expect(await screen.findByText('小李')).toBeInTheDocument()
    expect(screen.getByText('客服助手')).toBeInTheDocument()
    const times = [...document.querySelectorAll('time')].map((el) => el.getAttribute('datetime'))
    expect(times).toEqual(['2026-12-25T00:00:00.000Z', '2026-12-26T00:00:00.000Z'])
  })

  it('leaves the agent out when a person submitted directly', async () => {
    const [item] = await listRequests()
    listRequests.mockResolvedValueOnce([{ ...item, agentActorId: null as unknown as string }])
    render(<ApprovalsColumn />)
    expect(await screen.findByText('小李')).toBeInTheDocument()
    expect(screen.queryByText('经手')).not.toBeInTheDocument()
  })

  it('never shows a piece of an id where a name belongs', async () => {
    const [item] = await listRequests()
    listRequests.mockResolvedValueOnce([{ ...item, agentActorId: 'dddddddd-1111-2222' }])
    render(<ApprovalsColumn />)
    expect(await screen.findByText('名称不可见')).toHaveAttribute('title', 'dddddddd-1111-2222')
    expect(screen.queryByText('dddddddd')).not.toBeInTheDocument()
  })

  it('says a requester without an actor has left the team', async () => {
    const [item] = await listRequests()
    listRequests.mockResolvedValueOnce([{ ...item, requesterActorId: null as unknown as string }])
    render(<ApprovalsColumn />)
    expect(await screen.findByText('已不在团队')).toBeInTheDocument()
  })

  it('does not claim there is nothing to approve when loading fails', async () => {
    listRequests.mockRejectedValueOnce(new Error('HTTP 503'))
    render(<ApprovalsColumn />)
    expect(await screen.findByText('HTTP 503')).toBeInTheDocument()
    expect(screen.queryByText('没有待你审批的申请。')).not.toBeInTheDocument()
    expect(screen.queryByText('0')).not.toBeInTheDocument()
  })

  it('says so when there is nothing to approve', async () => {
    listRequests.mockResolvedValueOnce([])
    render(<ApprovalsColumn />)
    expect(await screen.findByText('没有待你审批的申请。')).toBeInTheDocument()
  })

  it('approves a request', async () => {
    render(<ApprovalsColumn />)
    await screen.findByText('修改客户手机号')
    fireEvent.click(screen.getByText('批准并执行'))
    await waitFor(() => expect(approve).toHaveBeenCalledWith('team-1', 'req-1', undefined))
  })

  it('picks up a background refresh without losing a half-written note', async () => {
    render(<ApprovalsColumn />)
    await screen.findByText('修改客户手机号')
    fireEvent.change(screen.getByLabelText('审批说明'), { target: { value: '写到一半' } })
    const [item] = await listRequests()
    listRequests.mockResolvedValueOnce([{ ...item, id: 'req-2', actionName: '调整客户等级' }, item])
    await act(() => usePendingApprovalsStore.getState().load('team-1'))
    expect(screen.getByText('调整客户等级')).toBeInTheDocument()
    expect(screen.getAllByLabelText('审批说明')[1]).toHaveValue('写到一半')
  })

  it('keeps the list when a background refresh fails', async () => {
    render(<ApprovalsColumn />)
    await screen.findByText('修改客户手机号')
    listRequests.mockRejectedValueOnce(new Error('HTTP 503'))
    await act(() => usePendingApprovalsStore.getState().load('team-1'))
    expect(screen.getByText('修改客户手机号')).toBeInTheDocument()
    expect(screen.getByText('HTTP 503')).toBeInTheDocument()
  })

  it('tells the approver a request now waits to be sent', async () => {
    approve.mockResolvedValueOnce({ id: 'req-1', actionName: 'crm', status: 'approved', result: null })
    render(<ApprovalsColumn />)
    await screen.findByText('修改客户手机号')
    fireEvent.click(screen.getByText('批准并执行'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('已批准，等待执行', { description: 'crm' }))
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('tells the approver when carrying it out failed, and why', async () => {
    approve.mockResolvedValueOnce({
      id: 'req-1', actionName: '修改客户手机号', status: 'failed', result: { reason: 'not_sent', httpStatus: null },
    })
    render(<ApprovalsColumn />)
    await screen.findByText('修改客户手机号')
    fireEvent.click(screen.getByText('批准并执行'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('已批准，但执行失败', {
      description: '修改客户手机号 · 连不上业务系统，没有发出修改',
    }))
  })
})
