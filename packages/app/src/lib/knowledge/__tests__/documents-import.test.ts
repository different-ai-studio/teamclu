import { describe, expect, it } from 'vitest'
import { fsScopeDirsForPicked, isDocumentsImportTarget, libraryDropKind } from '../documents-import'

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

describe('libraryDropKind', () => {
  it('imports into 资料库 and refuses 知识库, including the workspace links', () => {
    expect(libraryDropKind(`${SYNC}/documents`, { syncRoot: SYNC })).toBe('documents')
    expect(libraryDropKind(`${SYNC}/documents/hr`, { syncRoot: SYNC })).toBe('documents')
    expect(libraryDropKind(`${SYNC}/knowledge`, { syncRoot: SYNC })).toBe('knowledge')
    expect(libraryDropKind(`${SYNC}/knowledge/wiki`, { syncRoot: SYNC })).toBe('knowledge')
    expect(libraryDropKind('/work', { workspacePath: '/work', syncRoot: SYNC })).toBe('workspace')
    expect(libraryDropKind('/work/team-documents', { workspacePath: '/work' })).toBe('documents')
    expect(libraryDropKind('/work/team-knowledge', { workspacePath: '/work' })).toBe('knowledge')
    expect(libraryDropKind(null)).toBe('workspace')
  })

  it('keeps the same split when the path uses Windows separators', () => {
    const root = 'C:\\Users\\me\\.amuxd\\teams\\t1\\shared\\team-sync'
    expect(libraryDropKind(`${root}\\documents`, { syncRoot: root })).toBe('documents')
    expect(libraryDropKind(`${root}\\knowledge\\wiki`, { syncRoot: root })).toBe('knowledge')
    expect(libraryDropKind('C:\\work\\team-documents', { workspacePath: 'C:\\work' })).toBe('documents')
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
