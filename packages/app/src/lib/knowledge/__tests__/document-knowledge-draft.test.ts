import { describe, expect, it } from 'vitest'
import { distillFromDocument } from '@/lib/knowledge/document-knowledge-draft'

describe('distillFromDocument', () => {
  it('extracts bullets from a markdown note and does not copy the wall of prose', () => {
    const wall = `背景说明。${'这篇资料里贴了一大段过程记录。'.repeat(40)}`
    const draft = distillFromDocument({
      fileName: '对账口径.md',
      documentPath: 'documents/finance/对账口径.md',
      content: [
        wall,
        '',
        '## 结论',
        '- 以渠道单号为准',
        '- 下一步补一条 runbook',
      ].join('\n'),
    })
    expect(draft.title).toBe('对账口径')
    expect(draft.body).not.toContain('这篇资料里贴了一大段过程记录')
    expect(draft.body.length).toBeLessThan(wall.length)
    expect(draft.suggestions.some((item) => item.text.includes('渠道单号'))).toBe(true)
    expect(draft.suggestions.some((item) => item.text.includes('documents/finance/对账口径.md'))).toBe(
      true,
    )
    expect(draft.suggestedPath).toBe('对账口径.md')
  })

  it('stubs a binary file as a pointer back to 资料库, without inventing body text', () => {
    const draft = distillFromDocument({
      fileName: '合同.pdf',
      documentPath: 'documents/hr/合同.pdf',
      content: null,
    })
    expect(draft.title).toBe('合同')
    expect(draft.body).toContain('documents/hr/合同.pdf')
    expect(draft.body).not.toContain('%PDF')
    expect(draft.suggestions.some((item) => item.kind === 'followup')).toBe(true)
    expect(draft.suggestedPath).toBe('合同.md')
  })

  it('keeps the 资料库 pointer and explains a failed scan OCR', () => {
    const draft = distillFromDocument({
      fileName: '扫描合同.pdf',
      documentPath: 'documents/hr/扫描合同.pdf',
      content: null,
      extractNote: 'vision_declined',
    })
    expect(draft.body).toContain('documents/hr/扫描合同.pdf')
    expect(draft.suggestions.some((item) => item.text.includes('未能识别扫描件'))).toBe(true)
  })

  it('distills extracted PDF text instead of a pointer-only stub', () => {
    const draft = distillFromDocument({
      fileName: '请假制度.pdf',
      documentPath: 'documents/handbook/请假制度.pdf',
      content: '员工请假需提前申请。年假十五天。病假需要主管审批。这段文字足够长，用来抽出要点。',
    })
    expect(draft.suggestions.some((item) => item.text.includes('年假十五天'))).toBe(true)
    expect(draft.suggestions.some((item) => item.text.includes('documents/handbook/请假制度.pdf'))).toBe(
      true,
    )
  })
})
