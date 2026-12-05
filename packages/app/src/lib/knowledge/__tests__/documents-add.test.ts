/**
 * Adding into a documents folder this machine has not downloaded.
 *
 * The directory is created locally and the new files are copied in. The
 * teammate's files stay listed: they are not downloaded, not deleted, and a
 * new file is never given one of their names.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  disambiguatedName,
  ensureLocalDirectory,
  planDocumentCopies,
  plannedCopyPath,
  reservedDocumentBasenames,
  reservedDocumentFolderNames,
} from '../documents-add'

const HR = '/home/me/.amuxd/teams/t1/shared/team-sync/documents/hr'
const KNOWN = [
  'documents/hr/contract.pdf',
  'documents/hr/old/nested.pdf',
  'documents/other/note.txt',
]

describe('reserved document names', () => {
  it('reserves only the listed files directly in the target folder', () => {
    expect(reservedDocumentBasenames('documents/hr', KNOWN)).toEqual(new Set(['contract.pdf']))
    expect(reservedDocumentBasenames('documents', ['documents/hr/contract.pdf'])).toEqual(new Set())
    expect(reservedDocumentBasenames(null, KNOWN)).toEqual(new Set())
  })

  it('reserves the folder names of listed files nested under the target', () => {
    expect(reservedDocumentFolderNames('documents/hr', KNOWN)).toEqual(new Set(['old']))
    expect(reservedDocumentFolderNames('documents', KNOWN)).toEqual(new Set(['hr', 'other']))
  })
})

describe('disambiguatedName', () => {
  it('keeps a free name and uses the same " copy" spelling as an on-disk collision', () => {
    expect(disambiguatedName('notes.txt', () => false)).toBe('notes.txt')
    const taken = new Set(['contract.pdf', 'contract copy.pdf'])
    expect(disambiguatedName('contract.pdf', (name) => taken.has(name))).toBe('contract copy 2.pdf')
  })
})

describe('adding into a not-yet-downloaded folder', () => {
  it('creates the directory shell and does not write or download the listed files', async () => {
    const mkdir = vi.fn(async () => {})
    const exists = vi.fn(async () => false)
    const download = vi.fn()

    const staged = await ensureLocalDirectory(HR, { exists, mkdir })

    expect(staged).toEqual({ ok: true })
    expect(mkdir).toHaveBeenCalledTimes(1)
    expect(mkdir).toHaveBeenCalledWith(HR)
    expect(download).not.toHaveBeenCalled()

    const reserved = reservedDocumentBasenames('documents/hr', KNOWN)
    const copies = planDocumentCopies({
      sources: ['/tmp/contract.pdf', '/tmp/notes.txt'],
      reservedNames: reserved,
    })

    expect(copies).toEqual([
      { source: '/tmp/contract.pdf', destName: 'contract copy.pdf' },
      { source: '/tmp/notes.txt', destName: 'notes.txt' },
    ])
    const written = copies.map((copy) => plannedCopyPath(HR, copy.destName))
    expect(written).toContain(`${HR}/notes.txt`)
    expect(written).toContain(`${HR}/contract copy.pdf`)
    expect(written).not.toContain(`${HR}/contract.pdf`)
    expect(written).not.toContain(`${HR}/old/nested.pdf`)
  })

  it('reports why the shell could not be created and writes nothing', async () => {
    const mkdir = vi.fn(async () => {
      throw new Error('permission denied')
    })
    const staged = await ensureLocalDirectory(HR, {
      exists: async () => false,
      mkdir,
    })
    expect(staged).toEqual({ ok: false, reason: 'permission denied' })
  })

  it('leaves a directory that is already on disk alone', async () => {
    const mkdir = vi.fn(async () => {})
    const staged = await ensureLocalDirectory(HR, {
      exists: async () => true,
      mkdir,
    })
    expect(staged).toEqual({ ok: true })
    expect(mkdir).not.toHaveBeenCalled()
  })
})
