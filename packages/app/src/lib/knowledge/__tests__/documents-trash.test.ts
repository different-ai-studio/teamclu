import { describe, expect, it } from 'vitest'
import { knownDocumentKeysUnder } from '../documents-trash'

describe('knownDocumentKeysUnder', () => {
  const known = ['documents/hr/a.pdf', 'documents/hr/nested/b.pdf', 'documents/finance/c.pdf']

  it('returns a single known file', () => {
    expect(knownDocumentKeysUnder('documents/hr/a.pdf', known, false)).toEqual(['documents/hr/a.pdf'])
    expect(knownDocumentKeysUnder('documents/hr/missing.pdf', known, false)).toEqual([])
  })

  it('returns every known file under a folder', () => {
    expect(knownDocumentKeysUnder('documents/hr', known, true).sort()).toEqual([
      'documents/hr/a.pdf',
      'documents/hr/nested/b.pdf',
    ])
  })
})
