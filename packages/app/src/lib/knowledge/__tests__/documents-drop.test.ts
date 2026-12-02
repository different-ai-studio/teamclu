/**
 * OS drops into 资料库.
 *
 * Tauri delivers paths, not HTML5 directory entries. Linux file managers
 * often hand back `file://` URIs (and sometimes several in one uri-list
 * line). A drop on the empty library, or on the pane but not on a folder,
 * lands in the library root. A drop on a folder lands in that folder.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  documentsDropMessage,
  importPathsIntoDirectory,
  isOverDocumentsOrKnowledgePane,
  nodeFromDropHit,
  normalizeOsDropPath,
  normalizeOsDropPaths,
  resolveLibraryDropTarget,
} from '../documents-drop'

const ROOT = '/home/me/.amuxd/teams/t1/shared/team-sync/documents'

function t(key: string, options?: Record<string, unknown> | string): string {
  if (typeof options === 'string') return options
  const template = typeof options?.defaultValue === 'string' ? options.defaultValue : key
  return template.replace(/\{\{(\w+)\}\}/g, (_, name) => String(options?.[name] ?? ''))
}

describe('normalizeOsDropPath', () => {
  it('keeps plain paths from macOS, Windows, and Linux', () => {
    expect(normalizeOsDropPath('/Users/me/Desktop/report.pdf')).toBe('/Users/me/Desktop/report.pdf')
    expect(normalizeOsDropPath('C:\\Users\\me\\Desktop\\报告.pdf')).toBe('C:\\Users\\me\\Desktop\\报告.pdf')
    expect(normalizeOsDropPath('/home/me/docs/notes')).toBe('/home/me/docs/notes')
  })

  it('decodes file URIs, including Windows drives and percent-encoded names', () => {
    expect(normalizeOsDropPath('file:///Users/me/Desktop/My%20Folder')).toBe('/Users/me/Desktop/My Folder')
    expect(normalizeOsDropPath('file:///C:/Users/me/Desktop/%E6%8A%A5%E5%91%8A.pdf')).toBe(
      'C:/Users/me/Desktop/报告.pdf',
    )
    expect(normalizeOsDropPath('file://localhost/home/me/a%20b.pdf')).toBe('/home/me/a b.pdf')
    expect(normalizeOsDropPath('"file:///home/me/inbox"')).toBe('/home/me/inbox')
  })

  it('rejects an empty drop and a bare file URI with no path', () => {
    expect(normalizeOsDropPath('   ')).toBeNull()
    expect(normalizeOsDropPath('file:///')).toBeNull()
  })
})

describe('normalizeOsDropPaths', () => {
  it('splits a Linux uri-list into a file and a folder', () => {
    expect(normalizeOsDropPaths([
      'file:///home/me/report.pdf\r\nfile:///home/me/Contracts\r\n',
    ])).toEqual(['/home/me/report.pdf', '/home/me/Contracts'])
  })

  it('keeps a mix of plain paths and drops duplicates', () => {
    expect(normalizeOsDropPaths([
      '/Users/me/a.pdf',
      'file:///Users/me/a.pdf',
      '/Users/me/Folder',
    ])).toEqual(['/Users/me/a.pdf', '/Users/me/Folder'])
  })
})

describe('resolveLibraryDropTarget', () => {
  it('imports an empty-library drop into the library root', () => {
    expect(resolveLibraryDropTarget({ overPane: true, hit: null, treeRoot: ROOT })).toBe(ROOT)
  })

  it('imports a drop on a folder into that folder', () => {
    expect(resolveLibraryDropTarget({
      overPane: true,
      hit: { path: `${ROOT}/hr`, type: 'directory' },
      treeRoot: ROOT,
    })).toBe(`${ROOT}/hr`)
  })

  it('imports a drop on a file into that file\'s parent', () => {
    expect(resolveLibraryDropTarget({
      overPane: true,
      hit: { path: `${ROOT}/hr/合同.pdf`, type: 'file' },
      treeRoot: ROOT,
    })).toBe(`${ROOT}/hr`)
  })

  it('uses the library root when the file sits directly in it', () => {
    expect(resolveLibraryDropTarget({
      overPane: true,
      hit: { path: `${ROOT}/readme.txt`, type: 'file' },
      treeRoot: ROOT,
    })).toBe(ROOT)
  })

  it('ignores a drop that is not over the library', () => {
    expect(resolveLibraryDropTarget({
      overPane: false,
      hit: { path: `${ROOT}/hr`, type: 'directory' },
      treeRoot: ROOT,
    })).toBeNull()
  })

  it('falls back to the root when the row is not inside this tree', () => {
    expect(resolveLibraryDropTarget({
      overPane: true,
      hit: { path: '/somewhere/else', type: 'directory' },
      treeRoot: ROOT,
    })).toBe(ROOT)
  })

  it('resolves a Windows subdirectory the same way', () => {
    const root = 'C:\\Users\\me\\.amuxd\\teams\\t1\\shared\\team-sync\\documents'
    expect(resolveLibraryDropTarget({
      overPane: true,
      hit: { path: `${root}\\hr\\合同.pdf`, type: 'file' },
      treeRoot: root,
    })).toBe(`${root}\\hr`)
  })
})

describe('nodeFromDropHit', () => {
  it('reads the row the pointer is on', () => {
    const row = document.createElement('div')
    row.setAttribute('data-path', `${ROOT}/hr`)
    const child = document.createElement('span')
    row.appendChild(child)
    const hit = nodeFromDropHit(child, [
      { node: { path: `${ROOT}/hr`, type: 'directory' } },
    ])
    expect(hit).toEqual({ path: `${ROOT}/hr`, type: 'directory' })
  })

  it('ignores a row that belongs to another tree', () => {
    const row = document.createElement('div')
    row.setAttribute('data-path', '/work/src')
    expect(nodeFromDropHit(row, [
      { node: { path: `${ROOT}/hr`, type: 'directory' } },
    ])).toBeNull()
  })
})

describe('isOverDocumentsOrKnowledgePane', () => {
  it('is true for a documents or knowledge pane and false for the workspace pane', () => {
    const docs = document.createElement('div')
    docs.setAttribute('data-library-drop', 'documents')
    const knowledge = document.createElement('div')
    knowledge.setAttribute('data-library-drop', 'knowledge')
    const workspace = document.createElement('div')
    workspace.setAttribute('data-library-drop', 'workspace')
    const position = { x: 10, y: 10 }
    expect(isOverDocumentsOrKnowledgePane(position, docs, [])).toBe(true)
    expect(isOverDocumentsOrKnowledgePane(position, knowledge, [])).toBe(true)
    expect(isOverDocumentsOrKnowledgePane(position, workspace, [docs])).toBe(false)
  })
})

describe('importPathsIntoDirectory', () => {
  it('grants scope for a file and a folder before copying either', async () => {
    const allowScope = vi.fn(async () => {})
    const copy = vi.fn(async () => ({ ok: true as const }))
    const outcome = await importPathsIntoDirectory(
      ['/Users/me/Desktop/report.pdf', '/Users/me/Desktop/Contracts'],
      ROOT,
      { allowScope, copy },
    )
    expect(outcome).toEqual({ copied: 2, failures: [] })
    expect(allowScope).toHaveBeenCalledWith([
      '/Users/me/Desktop/report.pdf',
      '/Users/me/Desktop',
      '/Users/me/Desktop/Contracts',
    ])
    expect(allowScope.mock.invocationCallOrder[0]).toBeLessThan(copy.mock.invocationCallOrder[0])
    expect(copy).toHaveBeenCalledWith('/Users/me/Desktop/report.pdf', ROOT)
    expect(copy).toHaveBeenCalledWith('/Users/me/Desktop/Contracts', ROOT)
  })

  it('reports a partial failure and keeps the items that copied', async () => {
    const copy = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, reason: 'forbidden path: /locked' })
    const outcome = await importPathsIntoDirectory(
      ['/home/me/ok.pdf', '/home/me/locked.pdf'],
      ROOT,
      { allowScope: async () => {}, copy },
    )
    expect(outcome.copied).toBe(1)
    expect(outcome.failures).toEqual([
      { path: '/home/me/locked.pdf', name: 'locked.pdf', reason: 'forbidden path: /locked' },
    ])
    const message = documentsDropMessage(outcome, null, t)
    expect(message.level).toBe('error')
    expect(message.message).toContain('Added 1')
    expect(message.message).toContain('No permission to read "locked.pdf"')
  })

  it('explains a total failure, including a missing path and a folder dropped into itself', async () => {
    const missing = await importPathsIntoDirectory(
      ['/home/me/gone.pdf'],
      ROOT,
      { allowScope: async () => {}, copy: async () => ({ ok: false, reason: 'No such file or directory' }) },
    )
    expect(documentsDropMessage(missing, null, t).message).toContain('Could not find "gone.pdf"')

    const intoSelf = await importPathsIntoDirectory(
      [`${ROOT}/hr`],
      `${ROOT}/hr`,
      { allowScope: async () => {}, copy: vi.fn() },
    )
    expect(intoSelf.copied).toBe(0)
    expect(documentsDropMessage(intoSelf, 'hr', t).message).toContain("Can't drop a folder into itself")
  })

  it('says when a drop produced no usable path', async () => {
    const outcome = await importPathsIntoDirectory(
      ['file:///', '   '],
      ROOT,
      { allowScope: async () => {}, copy: vi.fn() },
    )
    expect(outcome.copied).toBe(0)
    expect(documentsDropMessage(outcome, null, t).message).toContain('No file path came through')
  })

  it('names the folder when the drop landed on one', () => {
    const message = documentsDropMessage({ copied: 2, failures: [] }, 'hr', t)
    expect(message).toEqual({
      level: 'success',
      message: 'Added 2 item(s) to "hr"',
    })
  })
})
