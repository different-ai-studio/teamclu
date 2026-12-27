import { beforeEach, describe, expect, it, vi } from 'vitest'

const listRequests = vi.fn()
const announceNewApprovals = vi.fn(async () => {})
vi.mock('@/lib/backend', () => ({ getBackend: () => ({ approvals: { listRequests } }) }))
vi.mock('@/lib/approvals/announce', () => ({ announceNewApprovals }))

const { usePendingApprovalsStore: store } = await import('../pending-approvals-store')
const req = (id: string) => ({ id })
const load = (team = 't1') => store.getState().load(team)
const ids = () => store.getState().items?.map((i) => i.id)

beforeEach(() => {
  store.getState().reset()
  listRequests.mockReset()
  announceNewApprovals.mockClear()
})

describe('pending approvals store', () => {
  it('announces only requests that arrive after the first answer, once each', async () => {
    listRequests.mockResolvedValueOnce([req('a')])
    await load()
    expect(announceNewApprovals).not.toHaveBeenCalled()

    listRequests.mockResolvedValue([req('b'), req('a')])
    await load()
    await load()
    expect(announceNewApprovals.mock.calls).toEqual([[[req('b')]]])
  })

  it('does not announce again when a request drops out and comes back', async () => {
    listRequests.mockResolvedValueOnce([req('a')]).mockResolvedValueOnce([]).mockResolvedValueOnce([req('a')])
    await load()
    await load()
    await load()
    expect(announceNewApprovals).not.toHaveBeenCalled()
  })

  it('a failed refresh keeps the last list and the next one recovers', async () => {
    listRequests.mockResolvedValueOnce([req('a')]).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([req('a')])
    await load()
    await load()
    expect(ids()).toEqual(['a'])
    expect(store.getState().error).toBe('offline')
    await load()
    expect(store.getState().error).toBeNull()
  })

  it('an older answer that arrives late does not bring a decided request back', async () => {
    let finishOld!: (v: unknown) => void
    listRequests.mockReturnValueOnce(new Promise((r) => { finishOld = r })).mockResolvedValueOnce([])
    const old = load()
    await load()
    finishOld([req('a')])
    await old
    expect(ids()).toEqual([])
  })

  it('another team starts over without announcing its backlog', async () => {
    listRequests.mockResolvedValueOnce([req('a')]).mockResolvedValueOnce([req('z')])
    await load('t1')
    await load('t2')
    expect(ids()).toEqual(['z'])
    expect(announceNewApprovals).not.toHaveBeenCalled()
  })

  it('an answer that lands after a reset is dropped', async () => {
    let finish!: (v: unknown) => void
    listRequests.mockReturnValueOnce(new Promise((r) => { finish = r }))
    const pending = load()
    store.getState().reset()
    finish([req('a')])
    await pending
    expect(store.getState().items).toBeNull()
  })
})
