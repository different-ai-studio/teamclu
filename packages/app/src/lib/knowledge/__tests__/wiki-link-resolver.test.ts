/**
 * Wiki-link clicks resolve against one knowledge root and, when the target is
 * missing, create a stub. The dangerous failures are silent: caching a failed
 * walk as "nothing exists" makes every later click create a duplicate, and
 * materializing a missing root shadows the daemon's `team-knowledge` symlink
 * so notes written there never sync.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type DirEntry = { name: string; isDirectory: boolean }

const fs = vi.hoisted(() => {
  const dirs = new Map<string, DirEntry[]>()
  const files = new Map<string, string>()
  const existing = new Set<string>()

  const reset = () => {
    dirs.clear()
    files.clear()
    existing.clear()
  }

  const putDir = (path: string, entries: DirEntry[]) => {
    dirs.set(path, entries)
    existing.add(path)
  }

  const putFile = (path: string, content = '') => {
    files.set(path, content)
    existing.add(path)
  }

  return {
    dirs,
    files,
    existing,
    reset,
    putDir,
    putFile,
    exists: vi.fn(async (path: string) => existing.has(path)),
    readDir: vi.fn(async (path: string) => {
      const entries = dirs.get(path)
      if (!entries) throw new Error(`ENOENT: ${path}`)
      return entries
    }),
    mkdir: vi.fn(async (path: string) => {
      existing.add(path)
      if (!dirs.has(path)) dirs.set(path, [])
    }),
    writeTextFile: vi.fn(async (path: string, content: string) => {
      files.set(path, content)
      existing.add(path)
    }),
  }
})

vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: (path: string) => fs.exists(path),
  readDir: (path: string) => fs.readDir(path),
  mkdir: (path: string, _opts?: unknown) => fs.mkdir(path),
  writeTextFile: (path: string, content: string) => fs.writeTextFile(path, content),
}))

const ROOT = '/home/u/.amuxd/teams/t1/shared/team-sync/knowledge'

async function load() {
  return import('@/lib/knowledge/wiki-link-resolver')
}

beforeEach(() => {
  vi.resetModules()
  fs.reset()
  fs.exists.mockClear()
  fs.readDir.mockClear()
  fs.mkdir.mockClear()
  fs.writeTextFile.mockClear()
  vi.useRealTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('resolveWikiLinkPath', () => {
  it('resolves a page name to an absolute path under the given root', async () => {
    fs.putDir(ROOT, [
      { name: 'Q2排期.md', isDirectory: false },
      { name: 'project', isDirectory: true },
    ])
    fs.putDir(`${ROOT}/project`, [{ name: 'roadmap.md', isDirectory: false }])
    fs.putFile(`${ROOT}/Q2排期.md`)
    fs.putFile(`${ROOT}/project/roadmap.md`)

    const { resolveWikiLinkPath } = await load()
    await expect(resolveWikiLinkPath(ROOT, 'q2排期')).resolves.toBe(`${ROOT}/Q2排期.md`)
    await expect(resolveWikiLinkPath(ROOT, 'roadmap')).resolves.toBe(`${ROOT}/project/roadmap.md`)
  })

  it('returns null when the target is not in the tree', async () => {
    fs.putDir(ROOT, [{ name: 'note.md', isDirectory: false }])
    const { resolveWikiLinkPath } = await load()
    await expect(resolveWikiLinkPath(ROOT, 'missing')).resolves.toBeNull()
  })

  it('does not resolve to a deleted note or a conflict copy', async () => {
    fs.putDir(ROOT, [{ name: '.trash', isDirectory: true }])
    fs.putDir(`${ROOT}/.trash`, [{ name: 'old.md', isDirectory: false }])
    const { resolveWikiLinkPath } = await load()
    await expect(resolveWikiLinkPath(ROOT, 'old')).resolves.toBeNull()
  })

  it('does not cache a failed walk as an empty vault', async () => {
    // A missing root (team not onboarded yet) must not park "unresolved" for
    // the TTL — the next click would otherwise create a stub over a real note
    // once the directory appears.
    const { resolveWikiLinkPath } = await load()
    await expect(resolveWikiLinkPath(ROOT, 'note')).resolves.toBeNull()

    fs.putDir(ROOT, [{ name: 'note.md', isDirectory: false }])
    fs.putFile(`${ROOT}/note.md`)
    await expect(resolveWikiLinkPath(ROOT, 'note')).resolves.toBe(`${ROOT}/note.md`)
  })

  it('reuses the cached map inside the TTL and rebuilds after it expires', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-23T00:00:00Z'))
    fs.putDir(ROOT, [{ name: 'note.md', isDirectory: false }])
    fs.putFile(`${ROOT}/note.md`)

    const { resolveWikiLinkPath } = await load()
    await resolveWikiLinkPath(ROOT, 'note')
    const walks = fs.readDir.mock.calls.length
    await resolveWikiLinkPath(ROOT, 'note')
    expect(fs.readDir.mock.calls.length).toBe(walks)

    vi.setSystemTime(new Date('2026-12-23T00:00:06Z'))
    await resolveWikiLinkPath(ROOT, 'note')
    expect(fs.readDir.mock.calls.length).toBeGreaterThan(walks)
  })

  it('stops walking past the depth cap so a symlink cycle cannot hang a click', async () => {
    let path = ROOT
    fs.putDir(ROOT, [{ name: 'd0', isDirectory: true }])
    for (let i = 0; i < 14; i++) {
      const next = `${path}/d${i}`
      fs.putDir(next, i === 13 ? [{ name: 'deep.md', isDirectory: false }] : [{ name: `d${i + 1}`, isDirectory: true }])
      path = next
    }
    fs.putFile(`${path}/deep.md`)

    const { resolveWikiLinkPath } = await load()
    await expect(resolveWikiLinkPath(ROOT, 'deep')).resolves.toBeNull()
  })
})

describe('createNoteFromLink', () => {
  it('refuses an empty name and a path that would escape the vault', async () => {
    fs.putDir(ROOT, [])
    const { createNoteFromLink } = await load()
    await expect(createNoteFromLink(ROOT, '   ')).rejects.toThrow(/empty/i)
    await expect(createNoteFromLink(ROOT, '../secret')).rejects.toThrow(/Invalid page name/)
    await expect(createNoteFromLink(ROOT, '/abs')).rejects.toThrow(/Invalid page name/)
    await expect(createNoteFromLink(ROOT, 'a\\b')).rejects.toThrow(/Invalid page name/)
    expect(fs.writeTextFile).not.toHaveBeenCalled()
  })

  it('does not double the extension, or make a note out of an attachment link', async () => {
    fs.putDir(ROOT, [])
    const { createNoteFromLink } = await load()
    await expect(createNoteFromLink(ROOT, 'runbook.md')).resolves.toBe(`${ROOT}/runbook.md`)
    fs.writeTextFile.mockClear()
    await expect(createNoteFromLink(ROOT, 'image.png')).rejects.toThrow()
    expect(fs.writeTextFile).not.toHaveBeenCalled()
  })

  it('does not materialize a missing knowledge root', async () => {
    const { createNoteFromLink } = await load()
    await expect(createNoteFromLink(ROOT, '新笔记')).rejects.toThrow(/not available yet/)
    expect(fs.mkdir).not.toHaveBeenCalled()
    expect(fs.writeTextFile).not.toHaveBeenCalled()
  })

  it('returns an existing note instead of overwriting it with an empty stub', async () => {
    fs.putDir(ROOT, [{ name: '对账口径.md', isDirectory: false }])
    fs.putFile(`${ROOT}/对账口径.md`, '# 真实正文\n')
    const { createNoteFromLink } = await load()
    await expect(createNoteFromLink(ROOT, '对账口径')).resolves.toBe(`${ROOT}/对账口径.md`)
    expect(fs.writeTextFile).not.toHaveBeenCalled()
    expect(fs.files.get(`${ROOT}/对账口径.md`)).toBe('# 真实正文\n')
  })

  it('creates a nested stub and invalidates the cached map', async () => {
    fs.putDir(ROOT, [])
    const { resolveWikiLinkPath, createNoteFromLink } = await load()
    await expect(resolveWikiLinkPath(ROOT, 'roadmap')).resolves.toBeNull()

    const created = await createNoteFromLink(ROOT, 'project/roadmap')
    expect(created).toBe(`${ROOT}/project/roadmap.md`)
    expect(fs.mkdir).toHaveBeenCalledWith(`${ROOT}/project`)
    const written = fs.files.get(created) ?? ''
    expect(written).toContain('title: project/roadmap')
    expect(written.startsWith('---\n')).toBe(true)

    fs.putDir(ROOT, [{ name: 'project', isDirectory: true }])
    fs.putDir(`${ROOT}/project`, [{ name: 'roadmap.md', isDirectory: false }])
    await expect(resolveWikiLinkPath(ROOT, 'roadmap')).resolves.toBe(created)
  })
})
