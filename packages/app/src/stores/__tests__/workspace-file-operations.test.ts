import { beforeEach, describe, expect, it, vi } from 'vitest'

const fs = vi.hoisted(() => ({
  exists: vi.fn(),
  rename: vi.fn(),
  readDir: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  mkdir: vi.fn(),
}))

vi.mock('@/lib/utils', () => ({ isTauri: () => true }))
vi.mock('@/lib/fs-scope', () => ({ allowFsScopeDirs: vi.fn(async () => {}) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
vi.mock('@tauri-apps/plugin-fs', () => fs)

import { useWorkspaceStore } from '../workspace'

beforeEach(() => {
  vi.clearAllMocks()
  fs.exists.mockResolvedValue(false)
  fs.rename.mockResolvedValue(undefined)
  fs.readDir.mockRejectedValue(new Error('not a directory'))
  fs.readFile.mockResolvedValue(new Uint8Array([1]))
  useWorkspaceStore.setState({
    fileTree: [],
    selectedFiles: [],
    lastSelectedFile: null,
    undoStack: [],
    clipboardPaths: [],
    clipboardMode: null,
    refreshFileTree: vi.fn(async () => {}),
  })
})

describe('selectFileRange', () => {
  it('follows the drawn order of a tree the store does not hold', () => {
    useWorkspaceStore.setState({ lastSelectedFile: '/docs/a.pdf' })
    useWorkspaceStore
      .getState()
      .selectFileRange('/docs/c.pdf', ['/docs/a.pdf', '/docs/b.pdf', '/docs/c.pdf', '/docs/d.pdf'])
    expect(useWorkspaceStore.getState().selectedFiles).toEqual([
      '/docs/a.pdf',
      '/docs/b.pdf',
      '/docs/c.pdf',
    ])
  })
})

describe('pasteFiles into a folder with listed-only names', () => {
  it('does not move a file onto one', async () => {
    useWorkspaceStore.setState({ clipboardPaths: ['/ws/a.pdf'], clipboardMode: 'cut' })
    expect(await useWorkspaceStore.getState().pasteFiles('/docs', new Set(['a.pdf']))).toBe(false)
    expect(fs.rename).not.toHaveBeenCalled()
  })

  it('copies under another name', async () => {
    useWorkspaceStore.setState({ clipboardPaths: ['/ws/a.pdf'], clipboardMode: 'copy' })
    expect(await useWorkspaceStore.getState().pasteFiles('/docs', new Set(['a.pdf']))).toBe(true)
    expect(fs.writeFile).toHaveBeenCalledWith('/docs/a copy.pdf', expect.anything())
  })
})

describe('undo of a rename', () => {
  it('leaves a file that has since taken the old name alone', async () => {
    fs.exists.mockResolvedValue(true)
    useWorkspaceStore.setState({
      undoStack: [
        {
          type: 'rename',
          description: 'Rename a.md to b.md',
          originalPath: '/ws/a.md',
          newPath: '/ws/b.md',
          isDirectory: false,
        },
      ] as never,
    })
    expect(await useWorkspaceStore.getState().undo()).toBe(false)
    expect(fs.rename).not.toHaveBeenCalled()
  })
})
