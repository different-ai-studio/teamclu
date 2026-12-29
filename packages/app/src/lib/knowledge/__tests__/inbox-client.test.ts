import { beforeEach, describe, expect, it, vi } from 'vitest'

const daemonRequest = vi.fn()
vi.mock('@/lib/daemon/daemon-local-client', () => ({
  daemonRequest: (path: string, init?: RequestInit) => daemonRequest(path, init),
}))

const {
  discardKnowledgeCandidate,
  getKnowledgeCandidate,
  isAlreadyExistsError,
  listKnowledgeInbox,
  proposeKnowledgeCandidate,
  publishKnowledgeCandidate,
} = await import('@/lib/knowledge/inbox-client')

describe('isAlreadyExistsError', () => {
  it('recognizes the daemon conflict wording', () => {
    expect(isAlreadyExistsError(new Error("'x.md' already exists; refusing to overwrite"))).toBe(
      true,
    )
    expect(isAlreadyExistsError(new Error('already_exists'))).toBe(true)
    expect(isAlreadyExistsError(new Error('daemon is not connected'))).toBe(false)
  })
})

describe('knowledge inbox client', () => {
  beforeEach(() => {
    daemonRequest.mockReset()
  })

  it('lists pending candidates and treats a missing items field as empty', async () => {
    daemonRequest.mockResolvedValueOnce({ items: [{ id: 'c1', title: '对账口径' }] })
    await expect(listKnowledgeInbox()).resolves.toEqual([{ id: 'c1', title: '对账口径' }])
    expect(daemonRequest).toHaveBeenCalledWith('/v1/knowledge/inbox', undefined)

    daemonRequest.mockResolvedValueOnce({})
    await expect(listKnowledgeInbox()).resolves.toEqual([])
  })

  it('encodes the candidate id in get, discard, and publish paths', async () => {
    daemonRequest.mockResolvedValue({ id: 'a/b' })
    await getKnowledgeCandidate('a/b')
    expect(daemonRequest).toHaveBeenCalledWith('/v1/knowledge/inbox/a%2Fb', undefined)

    daemonRequest.mockResolvedValue(undefined)
    await discardKnowledgeCandidate('a/b')
    expect(daemonRequest).toHaveBeenCalledWith('/v1/knowledge/inbox/a%2Fb', { method: 'DELETE' })

    daemonRequest.mockResolvedValue({ path: 'note.md' })
    await publishKnowledgeCandidate('a/b', {
      title: '对账口径',
      content: '正文',
      path: '20-domains/对账口径.md',
    })
    expect(daemonRequest).toHaveBeenCalledWith('/v1/knowledge/inbox/a%2Fb/publish', {
      method: 'POST',
      body: JSON.stringify({
        title: '对账口径',
        content: '正文',
        path: '20-domains/对账口径.md',
        overwrite: false,
      }),
    })
  })

  it('defaults propose source to session-header and publish overwrite to false', async () => {
    daemonRequest.mockResolvedValue({ id: 'c1' })
    await proposeKnowledgeCandidate({ title: '对账口径', content: '以渠道单号为准' })
    const body = JSON.parse((daemonRequest.mock.calls[0][1] as RequestInit).body as string)
    expect(daemonRequest.mock.calls[0][0]).toBe('/v1/knowledge/inbox')
    expect(body).toMatchObject({
      title: '对账口径',
      content: '以渠道单号为准',
      source: 'session-header',
    })
  })

  it('forwards overwrite when the reviewer asked to replace an existing page', async () => {
    daemonRequest.mockResolvedValue({ path: 'keep.md' })
    await publishKnowledgeCandidate('c1', {
      title: 'keep',
      content: 'new',
      path: 'keep.md',
      overwrite: true,
    })
    const body = JSON.parse((daemonRequest.mock.calls[0][1] as RequestInit).body as string)
    expect(body.overwrite).toBe(true)
  })
})
