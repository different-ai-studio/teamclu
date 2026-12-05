/**
 * A copy into 资料库 must not land on a name the team already has when that
 * file is not on this disk. The listed path stays untouched; the new bytes
 * go to a " copy" name.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fs = vi.hoisted(() => ({
  exists: vi.fn(async (_path: string) => false),
  readDir: vi.fn(async (_path: string): Promise<{ name: string; isDirectory: boolean }[]> => {
    throw new Error('not a directory')
  }),
  readFile: vi.fn(async () => new Uint8Array([1, 2, 3])),
  writeFile: vi.fn(async () => {}),
  mkdir: vi.fn(async () => {}),
}))

vi.mock('@/lib/utils', () => ({
  isTauri: () => true,
}))

vi.mock('@tauri-apps/plugin-fs', () => fs)

import { copyItemWithReason } from '../file-tree-operations'

const HR = '/docs/hr'

describe('copyItemWithReason reserved names', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fs.exists.mockResolvedValue(false)
    fs.readDir.mockRejectedValue(new Error('not a directory'))
    fs.readFile.mockResolvedValue(new Uint8Array([1, 2, 3]))
  })

  it('writes a colliding file under a copy name and never onto the listed path', async () => {
    const result = await copyItemWithReason('/tmp/contract.pdf', HR, {
      reservedNames: new Set(['contract.pdf']),
    })

    expect(result).toEqual({ ok: true })
    expect(fs.writeFile).toHaveBeenCalledWith(`${HR}/contract copy.pdf`, expect.any(Uint8Array))
    const written = fs.writeFile.mock.calls.map((call) => call[0])
    expect(written).not.toContain(`${HR}/contract.pdf`)
  })

  it('does not write a nested listed file when a folder is copied in', async () => {
    fs.readDir.mockImplementation(async (path: string) => {
      if (path === '/tmp/reports') return [{ name: 'contract.pdf', isDirectory: false }]
      throw new Error('not a directory')
    })

    const result = await copyItemWithReason('/tmp/reports', HR, {
      reservedIn: (dir) => (dir === `${HR}/reports` ? new Set(['contract.pdf']) : new Set()),
    })

    expect(result).toEqual({ ok: true })
    expect(fs.mkdir).toHaveBeenCalledWith(`${HR}/reports`)
    expect(fs.writeFile).toHaveBeenCalledWith(
      `${HR}/reports/contract copy.pdf`,
      expect.any(Uint8Array),
    )
    const written = fs.writeFile.mock.calls.map((call) => call[0])
    expect(written).not.toContain(`${HR}/reports/contract.pdf`)
  })
})
