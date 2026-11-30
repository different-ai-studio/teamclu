import { describe, expect, it } from 'vitest'
import { fsScopeDirsForPicked, isDocumentsImportTarget } from '../documents-import'

const SYNC = '/home/u/.amuxd/teams/t1/shared/team-sync'

describe('isDocumentsImportTarget', () => {
  it('is the documents root and anything inside it', () => {
    expect(isDocumentsImportTarget(`${SYNC}/documents`, { syncRoot: SYNC })).toBe(true)
    expect(isDocumentsImportTarget(`${SYNC}/documents/hr`, { syncRoot: SYNC })).toBe(true)
    expect(isDocumentsImportTarget(`${SYNC}/knowledge`, { syncRoot: SYNC })).toBe(false)
    expect(isDocumentsImportTarget(`${SYNC}/knowledge/wiki`, { syncRoot: SYNC })).toBe(false)
  })

  it('matches the same folders when the path is spelled with backslashes', () => {
    const root = 'C:\\Users\\me\\.amuxd\\teams\\t1\\shared\\team-sync'
    expect(isDocumentsImportTarget(`${root}\\documents`, { syncRoot: root })).toBe(true)
    expect(isDocumentsImportTarget(`${root}\\documents\\hr`, { syncRoot: root })).toBe(true)
    expect(isDocumentsImportTarget(`${root}\\knowledge`, { syncRoot: root })).toBe(false)
  })

  it('treats the workspace team-documents link as the library root', () => {
    expect(
      isDocumentsImportTarget('/work/team-documents', { workspacePath: '/work' }),
    ).toBe(true)
    expect(
      isDocumentsImportTarget('/work/team-knowledge', { workspacePath: '/work' }),
    ).toBe(false)
    expect(
      isDocumentsImportTarget('C:\\work\\team-documents', { workspacePath: 'C:\\work' }),
    ).toBe(true)
  })
})

describe('fsScopeDirsForPicked', () => {
  it('grants a picked file through its parent and a picked folder itself', () => {
    expect(fsScopeDirsForPicked(['/Users/me/Library/Mail'])).toEqual([
      '/Users/me/Library/Mail',
      '/Users/me/Library',
    ])
    expect(fsScopeDirsForPicked(['C:\\Users\\me\\Documents\\Outlook Files\\note.msg'])).toEqual([
      'C:\\Users\\me\\Documents\\Outlook Files\\note.msg',
      'C:\\Users\\me\\Documents\\Outlook Files',
    ])
  })
})
