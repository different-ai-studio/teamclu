import { beforeEach, describe, expect, it, vi } from 'vitest'

const listKnowledgeInbox = vi.fn()
const discardKnowledgeCandidate = vi.fn()

vi.mock('@/lib/knowledge/inbox-client', () => ({
  listKnowledgeInbox: () => listKnowledgeInbox(),
  discardKnowledgeCandidate: (id: string) => discardKnowledgeCandidate(id),
}))

const { useKnowledgeInboxStore } = await import('../knowledge-inbox')

const candidate = (id: string, title: string) => ({
  id,
  teamId: 't',
  sessionId: 's',
  title,
  body: '',
  suggestedPath: '',
  source: 'session-header' as const,
  createdAt: '2026-09-11T00:00:00Z',
  status: 'pending' as const,
})

beforeEach(() => {
  listKnowledgeInbox.mockReset()
  discardKnowledgeCandidate.mockReset()
  useKnowledgeInboxStore.setState({ items: [], loading: false, error: null })
})

describe('knowledge inbox store', () => {
  it('loads pending candidates from the daemon', async () => {
    listKnowledgeInbox.mockResolvedValue([candidate('c1', '对账口径')])
    await useKnowledgeInboxStore.getState().load()
    expect(useKnowledgeInboxStore.getState().items).toEqual([candidate('c1', '对账口径')])
    expect(useKnowledgeInboxStore.getState().loading).toBe(false)
    expect(useKnowledgeInboxStore.getState().error).toBeNull()
  })

  it('skips a second load while one is already in flight', async () => {
    let release: (value: unknown) => void = () => {}
    listKnowledgeInbox.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve
        }),
    )
    const first = useKnowledgeInboxStore.getState().load()
    const second = useKnowledgeInboxStore.getState().load()
    expect(listKnowledgeInbox).toHaveBeenCalledTimes(1)
    release([candidate('c1', '对账口径')])
    await Promise.all([first, second])
    expect(useKnowledgeInboxStore.getState().items).toHaveLength(1)
  })

  it('records a load failure without wiping the previous list', async () => {
    useKnowledgeInboxStore.setState({ items: [candidate('c1', '旧稿')] })
    listKnowledgeInbox.mockRejectedValue(new Error('daemon is not connected'))
    await useKnowledgeInboxStore.getState().load()
    expect(useKnowledgeInboxStore.getState().error).toBe('daemon is not connected')
    expect(useKnowledgeInboxStore.getState().items).toEqual([candidate('c1', '旧稿')])
    expect(useKnowledgeInboxStore.getState().loading).toBe(false)
  })

  it('drops a discarded candidate from the local list', async () => {
    useKnowledgeInboxStore.setState({
      items: [candidate('c1', '对账口径'), candidate('c2', '渠道状态')],
    })
    discardKnowledgeCandidate.mockResolvedValue(undefined)
    await useKnowledgeInboxStore.getState().remove('c1')
    expect(discardKnowledgeCandidate).toHaveBeenCalledWith('c1')
    expect(useKnowledgeInboxStore.getState().items.map((item) => item.id)).toEqual(['c2'])
  })
})
