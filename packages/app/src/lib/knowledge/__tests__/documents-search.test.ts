import { describe, expect, it } from 'vitest'

import { documentsSearchAbsPath, highlightSnippet } from '../documents-search'

describe('documentsSearchAbsPath', () => {
  it('joins a sync key under the documents root', () => {
    expect(documentsSearchAbsPath('/team/documents', 'documents/hr/leave.md')).toBe(
      '/team/documents/hr/leave.md',
    )
  })

  it('rejects paths outside documents and parent traversal', () => {
    expect(documentsSearchAbsPath('/team/documents', 'knowledge/a.md')).toBeNull()
    expect(documentsSearchAbsPath('/team/documents', 'documents/../secret.md')).toBeNull()
    expect(documentsSearchAbsPath('/team/documents', 'documents/')).toBeNull()
  })

  it('accepts two dots inside a name', () => {
    expect(documentsSearchAbsPath('/team/documents', 'documents/hr/报告..pdf')).toBe(
      '/team/documents/hr/报告..pdf',
    )
  })

  it('keeps Windows separators when the documents root uses them', () => {
    expect(documentsSearchAbsPath('C:\\team\\documents', 'documents/hr/leave.md')).toBe(
      'C:\\team\\documents\\hr\\leave.md',
    )
  })
})

describe('highlightSnippet', () => {
  it('marks the query in the snippet', () => {
    expect(highlightSnippet('渠道对账口径说明', '对账')).toEqual([
      { text: '渠道', hit: false },
      { text: '对账', hit: true },
      { text: '口径说明', hit: false },
    ])
  })

  it('returns the snippet unmarked when the query is empty', () => {
    expect(highlightSnippet('渠道对账', '   ')).toEqual([{ text: '渠道对账', hit: false }])
  })

  it('matches English terms case-insensitively and prefers the longer term', () => {
    expect(highlightSnippet('Channel status page', 'channel')).toEqual([
      { text: 'Channel', hit: true },
      { text: ' status page', hit: false },
    ])
  })

  it('highlights every term and ignores case', () => {
    expect(highlightSnippet('Payroll calendar', 'payroll CALENDAR')).toEqual([
      { text: 'Payroll', hit: true },
      { text: ' ', hit: false },
      { text: 'calendar', hit: true },
    ])
  })
})
