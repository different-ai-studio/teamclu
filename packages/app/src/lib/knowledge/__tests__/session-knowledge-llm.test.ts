import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  distillDocumentWithTeamLlm,
  distillWithTeamLlm,
  splitDocument,
} from '@/lib/knowledge/session-knowledge-llm'

const getFreshAccessToken = vi.fn()

vi.mock('@/lib/auth/session-store', () => ({
  getFreshAccessToken: () => getFreshAccessToken(),
}))

vi.mock('@/stores/team-mode', () => ({
  useTeamModeStore: {
    getState: () => ({
      teamModelConfig: {
        baseUrl: 'https://api.example.com/ai/v1/teams/t1',
        model: 'team-fast',
        modelName: 'Fast',
      },
    }),
  },
}))

describe('distillWithTeamLlm', () => {
  beforeEach(() => {
    getFreshAccessToken.mockReset()
    getFreshAccessToken.mockResolvedValue('tok')
  })

  it('returns a distilled draft from the team gateway', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: '对账口径',
                  suggestedPath: '20-domains/payments/对账口径.md',
                  summary: '以渠道单号为准',
                  suggestions: [{ kind: 'decision', text: '以渠道单号为准' }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    const draft = await distillWithTeamLlm({
      title: '对账',
      messages: [{ content: '结论：以渠道单号为准', isAgent: true, kind: 1 }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(draft?.title).toBe('对账口径')
    expect(draft?.body).toContain('以渠道单号为准')
    expect(draft?.body).not.toContain('user:')
    expect(fetchImpl).toHaveBeenCalled()
  })

  it('distills a document excerpt with a document-specific prompt', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: '合同要点',
                  suggestedPath: '20-domains/合同.md',
                  summary: '以盖章版为准',
                  suggestions: [{ kind: 'decision', text: '以盖章版为准' }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    const draft = await distillDocumentWithTeamLlm({
      title: '合同',
      text: '结论：以盖章版为准。',
      documentPath: 'documents/hr/合同.md',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(draft?.title).toBe('合同要点')
    const body = JSON.parse((fetchImpl.mock.calls[0][1] as { body: string }).body) as {
      messages: Array<{ role: string; content: string }>
    }
    expect(body.messages[0].content).toContain('资料')
    expect(body.messages[1].content).toContain('documents/hr/合同.md')
    expect(body.messages[1].content).not.toMatch(/^会话标题/)
  })

  it('returns null when the gateway is down', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 502 }))
    const draft = await distillWithTeamLlm({
      title: '对账',
      messages: [{ content: 'x', isAgent: true, kind: 1 }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(draft).toBeNull()
  })
})

describe('distillDocumentWithTeamLlm on a long file', () => {
  beforeEach(() => {
    getFreshAccessToken.mockReset()
    getFreshAccessToken.mockResolvedValue('tok')
  })

  const reply = (title: string, texts: string[]) =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                title,
                suggestedPath: `${title}.md`,
                summary: `${title}摘要`,
                suggestions: texts.map((text) => ({ kind: 'fact', text })),
              }),
            },
          },
        ],
      }),
      { status: 200 },
    )
  const userText = (init: unknown) =>
    (JSON.parse((init as { body: string }).body) as { messages: Array<{ content: string }> })
      .messages.map((message) => message.content)
  const longText = (parts: number) =>
    Array.from({ length: parts }, (_, i) => `第${i}章 ${'字'.repeat(5500)}`).join('\n\n')

  it('sends every part and merges their points', async () => {
    const seen: string[] = []
    const fetchImpl = vi.fn(async (_url: unknown, init: unknown) => {
      const [system, user] = userText(init)
      if (system.includes('分段整理')) return reply('合并稿', [`合并 ${user.includes('要点第2章')}`])
      const chapter = /第(\d)章/.exec(user)![1]
      seen.push(chapter)
      return reply(`第${chapter}章`, [`要点第${chapter}章`])
    })
    const draft = await distillDocumentWithTeamLlm({
      title: '手册',
      text: longText(3),
      documentPath: 'documents/手册.md',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(seen.sort()).toEqual(['0', '1', '2'])
    expect(draft?.title).toBe('合并稿')
    expect(draft?.body).toContain('合并 true')
    expect(draft?.body).not.toContain('其余部分')
  })

  it('keeps points from every part when the merge fails, and says what is missing', async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init: unknown) => {
      const [system, user] = userText(init)
      if (system.includes('分段整理')) return new Response('', { status: 502 })
      const chapter = /第(\d)章/.exec(user)![1]
      if (chapter === '1') return new Response('', { status: 502 })
      return reply(`第${chapter}章`, Array.from({ length: 8 }, (_, i) => `第${chapter}章要点${i}`))
    })
    const draft = await distillDocumentWithTeamLlm({
      title: '手册',
      text: longText(3),
      documentPath: 'documents/手册.md',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(draft?.suggestions).toHaveLength(8)
    expect(draft?.body).toContain('第0章要点0')
    expect(draft?.body).toContain('第2章要点0')
    expect(draft?.body).toContain('其余部分请对照原文补写')
  })

  it('stops at the part limit and says so', async () => {
    const fetchImpl = vi.fn(async () => reply('要点', ['一条要点内容']))
    const draft = await distillDocumentWithTeamLlm({
      title: '手册',
      text: longText(12),
      documentPath: 'documents/手册.md',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    // Eight parts and the merge.
    expect(fetchImpl).toHaveBeenCalledTimes(9)
    expect(draft?.body).toContain('其余部分请对照原文补写')
  })

  it('gives up after the first batch when the gateway is down', async () => {
    const fetchImpl = vi.fn(async () => new Response('', { status: 502 }))
    const draft = await distillDocumentWithTeamLlm({
      title: '手册',
      text: longText(8),
      documentPath: 'documents/手册.md',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(draft).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('splits without losing text', () => {
    const text = `${'甲'.repeat(70)}\n\n${'乙'.repeat(70)}。${'丙'.repeat(150)}`
    const parts = splitDocument(text, 100)
    expect(parts.every((part) => part.length <= 100)).toBe(true)
    expect(parts.join('')).toBe(text.replace('\n\n', ''))
  })
})
