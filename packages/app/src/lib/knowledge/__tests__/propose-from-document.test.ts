import { beforeEach, describe, expect, it, vi } from 'vitest'

const proposeKnowledgeCandidate = vi.fn()
const openKnowledgeReview = vi.fn()
const inboxLoad = vi.fn()
const distillDocumentWithTeamLlm = vi.fn()
const fetchDocuments = vi.fn()
const extractDocumentText = vi.fn()
const readText = vi.fn()

vi.mock('@/lib/knowledge/inbox-client', () => ({
  proposeKnowledgeCandidate: (...args: unknown[]) => proposeKnowledgeCandidate(...args),
}))

vi.mock('@/lib/tabs/knowledge-tabs', () => ({
  openKnowledgeReview: (...args: unknown[]) => openKnowledgeReview(...args),
}))

vi.mock('@/lib/knowledge/session-knowledge-llm', () => ({
  distillDocumentWithTeamLlm: (...args: unknown[]) => distillDocumentWithTeamLlm(...args),
}))

vi.mock('@/stores/knowledge-inbox', () => ({
  useKnowledgeInboxStore: {
    getState: () => ({ load: inboxLoad }),
  },
}))

vi.mock('@/lib/daemon/daemon-local-client', () => ({
  fetchDocuments: (...args: unknown[]) => fetchDocuments(...args),
}))

vi.mock('@tauri-apps/plugin-fs', () => ({ exists: vi.fn(async () => false) }))

vi.mock('@/lib/knowledge/document-extract', () => ({
  extractDocumentText: (...args: unknown[]) => extractDocumentText(...args),
}))

describe('proposeDocumentToKnowledge', () => {
  beforeEach(() => {
    proposeKnowledgeCandidate.mockReset()
    openKnowledgeReview.mockReset()
    inboxLoad.mockReset()
    distillDocumentWithTeamLlm.mockReset()
    fetchDocuments.mockReset()
    extractDocumentText.mockReset()
    readText.mockReset()
    inboxLoad.mockResolvedValue(undefined)
    distillDocumentWithTeamLlm.mockResolvedValue(null)
    fetchDocuments.mockResolvedValue(1)
    proposeKnowledgeCandidate.mockResolvedValue({ id: 'cand-d', title: '对账口径' })
  })

  it('proposes distilled markdown instead of the full document', async () => {
    const wall = `背景说明。${'这篇资料里贴了一大段过程记录。'.repeat(20)}`
    readText.mockResolvedValue(
      [wall, '', '## 结论', '- 以渠道单号为准'].join('\n'),
    )
    const { proposeDocumentToKnowledge } = await import('@/lib/knowledge/propose-from-document')
    await proposeDocumentToKnowledge({
      absPath: '/vault/documents/finance/对账口径.md',
      documentPath: 'documents/finance/对账口径.md',
      readText,
    })
    const payload = proposeKnowledgeCandidate.mock.calls[0][0] as {
      content: string
      suggestions: Array<{ text: string }>
    }
    expect(payload.content).toContain('以渠道单号为准')
    expect(payload.content).not.toContain('这篇资料里贴了一大段过程记录')
    expect(proposeKnowledgeCandidate).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '对账口径',
        source: 'document',
        documentPath: 'documents/finance/对账口径.md',
        suggestedPath: '对账口径.md',
      }),
    )
    expect(openKnowledgeReview).toHaveBeenCalledWith('cand-d', '对账口径')
    expect(fetchDocuments).not.toHaveBeenCalled()
  })

  it('extracts PDF text and distills it instead of proposing a pointer-only page', async () => {
    extractDocumentText.mockResolvedValue({
      ok: true,
      quality: 'accepted',
      text: '员工请假需提前三天申请。年假十五天，病假需要主管审批。',
      markdown: '',
      sourceSha256: 'abc',
      extractorName: 'pdf-text-v1',
      usedOcr: false,
      cached: false,
      degradedReason: '',
    })
    const { proposeDocumentToKnowledge } = await import('@/lib/knowledge/propose-from-document')
    await proposeDocumentToKnowledge({
      absPath: '/vault/documents/hr/合同.pdf',
      documentPath: 'documents/hr/合同.pdf',
      teamId: 'team-1',
      readText,
    })
    expect(readText).not.toHaveBeenCalled()
    expect(extractDocumentText).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 'team-1',
        documentPath: 'documents/hr/合同.pdf',
        ocr: true,
      }),
    )
    expect(distillDocumentWithTeamLlm).toHaveBeenCalled()
    const payload = proposeKnowledgeCandidate.mock.calls[0][0] as { content: string }
    expect(payload.content).toContain('documents/hr/合同.pdf')
    expect(payload.content).toMatch(/请假|年假/)
  })

  it('falls back to a pointer page when scan OCR is unavailable', async () => {
    extractDocumentText.mockResolvedValue({
      ok: false,
      quality: 'vision_declined',
      text: '',
      markdown: '',
      sourceSha256: 'abc',
      extractorName: 'pdf-text-v1',
      usedOcr: false,
      cached: false,
      degradedReason: 'vision_declined',
    })
    const { proposeDocumentToKnowledge } = await import('@/lib/knowledge/propose-from-document')
    await proposeDocumentToKnowledge({
      absPath: '/vault/documents/hr/扫描合同.pdf',
      documentPath: 'documents/hr/扫描合同.pdf',
      teamId: 'team-1',
      readText,
    })
    expect(distillDocumentWithTeamLlm).not.toHaveBeenCalled()
    const payload = proposeKnowledgeCandidate.mock.calls[0][0] as {
      content: string
      suggestions: Array<{ text: string }>
    }
    expect(payload.content).toContain('documents/hr/扫描合同.pdf')
    expect(payload.suggestions.some((item) => item.text.includes('未能识别扫描件'))).toBe(true)
  })

  it('stops when the document did not arrive, instead of proposing an empty draft', async () => {
    fetchDocuments.mockResolvedValue(0)
    const { proposeDocumentToKnowledge } = await import('@/lib/knowledge/propose-from-document')
    await expect(
      proposeDocumentToKnowledge({
        absPath: '/vault/documents/finance/对账口径.md',
        documentPath: 'documents/finance/对账口径.md',
        needsFetch: true,
        teamId: 'team-1',
        readText,
      }),
    ).rejects.toThrow()
    expect(readText).not.toHaveBeenCalled()
    expect(proposeKnowledgeCandidate).not.toHaveBeenCalled()
  })

  it('fetches a listed-only document before reading', async () => {
    readText.mockResolvedValue('结论：以渠道单号为准。')
    const { proposeDocumentToKnowledge } = await import('@/lib/knowledge/propose-from-document')
    await proposeDocumentToKnowledge({
      absPath: '/vault/documents/finance/对账口径.md',
      documentPath: 'documents/finance/对账口径.md',
      needsFetch: true,
      teamId: 'team-1',
      readText,
    })
    expect(fetchDocuments).toHaveBeenCalledWith('team-1', ['documents/finance/对账口径.md'])
    expect(readText).toHaveBeenCalled()
  })
})
