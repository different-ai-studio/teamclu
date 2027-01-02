/**
 * Regression: OS drops must widen the tauri-plugin-fs scope before copying.
 *
 * Tauri's own drop handler grants dropped paths only to the asset-protocol
 * scope (`tauri::Scopes`), never to tauri-plugin-fs. Under the narrow SEC-2
 * scope, copying a file dropped from outside the granted roots (Desktop,
 * Downloads, …) failed with "forbidden path" and the UI showed 复制文件失败 —
 * for single files and folders alike. The hook must call `allowFsScopeDirs`
 * with the dropped paths BEFORE `copyExternalFiles` reads them.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { useOsFileDrop } from '../file-tree/use-os-file-drop'

const h = vi.hoisted(() => ({
  handlers: new Map<string, Array<(event: unknown) => unknown>>(),
  allowFsScopeDirs: vi.fn(async () => {}),
  copyExternalFiles: vi.fn(async () => true),
  copyItemWithReason: vi.fn(async () => ({ ok: true as const })),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  windows: false,
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => {
      if (typeof fallback === 'string') return fallback
      if (fallback && typeof fallback === 'object' && 'defaultValue' in fallback) {
        const opts = fallback as Record<string, unknown>
        const template = String(opts.defaultValue ?? key)
        return template.replace(/\{\{(\w+)\}\}/g, (_, name) => String(opts[name] ?? ''))
      }
      return key
    },
  }),
}))
vi.mock('sonner', () => ({
  toast: { success: h.toastSuccess, error: h.toastError, info: vi.fn() },
}))
vi.mock('@/lib/utils', () => ({ isTauri: () => true }))
vi.mock('@/lib/platform', () => ({ isWindowsPlatform: () => h.windows }))
vi.mock('@/lib/fs-scope', () => ({ allowFsScopeDirs: h.allowFsScopeDirs }))
vi.mock('../file-tree-operations', () => ({
  copyExternalFiles: h.copyExternalFiles,
  copyItemWithReason: h.copyItemWithReason,
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: unknown) => unknown) => {
    const list = h.handlers.get(name) ?? []
    list.push(handler)
    h.handlers.set(name, list)
    return () => {
      const current = h.handlers.get(name) ?? []
      h.handlers.set(name, current.filter((item) => item !== handler))
    }
  }),
}))

function setup(overrides: Partial<Parameters<typeof useOsFileDrop>[0]> = {}) {
  const refreshFileTree = vi.fn(async () => {})
  const expandDirectory = vi.fn(async () => {})
  const utils = renderHook(() =>
    useOsFileDrop({
      workspacePath: '/work',
      treeRoot: '/work/docs',
      refreshFileTree: refreshFileTree as never,
      expandDirectory: expandDirectory as never,
      dragSourcePathRef: { current: null },
      dragOverPathRef: { current: null },
      flatNodesRef: { current: [] },
      moveIntoRef: { current: vi.fn(async () => {}) },
      setDragSourcePath: vi.fn(),
      setDragOverPath: vi.fn(),
      ...overrides,
    }),
  )
  return { ...utils, refreshFileTree, expandDirectory }
}

async function drop(paths: string[], position: { x: number; y: number } = { x: 10, y: 10 }) {
  const handlers = h.handlers.get('tauri://drag-drop') ?? []
  expect(handlers.length).toBeGreaterThan(0)
  for (const handler of [...handlers]) {
    await handler({ payload: { paths, position } })
  }
}

const DOCS = '/home/me/.amuxd/teams/t1/shared/team-sync/documents'

function pane(kind: 'documents' | 'knowledge' | 'workspace', left = 0) {
  const el = document.createElement('div')
  el.setAttribute('data-library-drop', kind)
  el.getBoundingClientRect = () => ({
    x: left,
    y: 0,
    left,
    top: 0,
    right: left + 320,
    bottom: 640,
    width: 320,
    height: 640,
    toJSON() { return {} },
  })
  document.body.appendChild(el)
  return el
}

beforeEach(() => {
  // jsdom has no layout engine; the drop handler hit-tests the chat composer.
  document.body.replaceChildren()
  document.elementFromPoint = vi.fn(() => null)
  h.handlers.clear()
  h.allowFsScopeDirs.mockClear()
  h.copyExternalFiles.mockClear()
  h.copyExternalFiles.mockResolvedValue(true)
  h.copyItemWithReason.mockClear()
  h.copyItemWithReason.mockResolvedValue({ ok: true })
  h.toastError.mockClear()
  h.toastSuccess.mockClear()
  h.windows = false
})

describe('useOsFileDrop external drops', () => {
  it('treats a 125% Windows drop on the composer as a chat drop, not a workspace copy', async () => {
    const input = document.createElement('div')
    input.setAttribute('data-testid', 'chat-input-area')
    input.getBoundingClientRect = () => ({
      x: 400,
      y: 700,
      left: 400,
      top: 700,
      right: 900,
      bottom: 780,
      width: 500,
      height: 80,
      toJSON() { return {} },
    })
    document.body.appendChild(input)
    const scale = window.devicePixelRatio
    h.windows = true
    Object.defineProperty(window, 'devicePixelRatio', { value: 1.25, configurable: true })
    try {
      setup()
      await waitFor(() => expect(h.handlers.has('tauri://drag-drop')).toBe(true))
      await drop(['C:\\Users\\me\\Desktop\\note.txt'], { x: 650 * 1.25, y: 740 * 1.25 })
      expect(document.elementFromPoint).toHaveBeenCalledWith(650, 740)
      expect(h.copyExternalFiles).not.toHaveBeenCalled()
    } finally {
      h.windows = false
      Object.defineProperty(window, 'devicePixelRatio', { value: scale, configurable: true })
    }
  })

  it('hands an internal row drag to the guarded move', async () => {
    const moveInto = vi.fn(async () => {})
    setup({
      dragSourcePathRef: { current: '/work/docs/a.md' },
      dragOverPathRef: { current: '/work/docs/sub' },
      moveIntoRef: { current: moveInto },
    })
    await waitFor(() => expect(h.handlers.get('tauri://drag-drop')?.length).toBe(1))
    await drop([])
    expect(moveInto).toHaveBeenCalledWith('/work/docs/a.md', '/work/docs/sub')
  })

  it('grants the plugin-fs scope for dropped paths before copying them', async () => {
    const { refreshFileTree } = setup()
    await waitFor(() => expect(h.handlers.has('tauri://drag-drop')).toBe(true))

    const paths = ['C:\\Users\\me\\Desktop\\report.pdf']
    await drop(paths)

    expect(h.allowFsScopeDirs).toHaveBeenCalledWith(paths)
    expect(h.copyExternalFiles).toHaveBeenCalledWith(paths, '/work/docs')
    // Order matters: reading before the grant is the forbidden-path failure.
    expect(h.allowFsScopeDirs.mock.invocationCallOrder[0]).toBeLessThan(
      h.copyExternalFiles.mock.invocationCallOrder[0],
    )
    expect(refreshFileTree).toHaveBeenCalled()
    expect(h.toastError).not.toHaveBeenCalled()
  })

  it('grants folder drops too (recursive grant happens Rust-side)', async () => {
    setup()
    await waitFor(() => expect(h.handlers.has('tauri://drag-drop')).toBe(true))

    const paths = ['C:\\Users\\me\\Desktop\\contracts']
    await drop(paths)

    expect(h.allowFsScopeDirs).toHaveBeenCalledWith(paths)
    expect(h.copyExternalFiles).toHaveBeenCalledWith(paths, '/work/docs')
  })

  it('still reports a copy failure when the copy itself fails', async () => {
    setup()
    await waitFor(() => expect(h.handlers.has('tauri://drag-drop')).toBe(true))

    h.copyExternalFiles.mockResolvedValue(false)
    await drop(['C:\\Users\\me\\Desktop\\locked.xlsx'])

    expect(h.allowFsScopeDirs).toHaveBeenCalled()
    expect(h.toastError).toHaveBeenCalled()
  })

  it('leaves a 资料库 drop to the documents listener when both trees are mounted', async () => {
    const el = pane('documents')
    document.elementFromPoint = vi.fn(() => el)
    setup({ workspacePath: '/work', treeRoot: '/work' })
    setup({
      workspacePath: '/work',
      treeRoot: DOCS,
      libraryKind: 'documents',
      getDropPane: () => el,
    })
    await waitFor(() => expect(h.handlers.get('tauri://drag-drop')?.length).toBe(2))

    await drop(['/Users/me/Desktop/report.pdf'])

    expect(h.copyItemWithReason).toHaveBeenCalledTimes(1)
    expect(h.copyItemWithReason).toHaveBeenCalledWith('/Users/me/Desktop/report.pdf', DOCS)
    expect(h.copyExternalFiles).not.toHaveBeenCalled()
  })

  it('does not also copy a drop that landed on 资料库', async () => {
    pane('documents', 0)
    document.elementFromPoint = vi.fn(() => document.querySelector('[data-library-drop="documents"]'))
    setup()
    await waitFor(() => expect(h.handlers.has('tauri://drag-drop')).toBe(true))

    await drop(['/Users/me/Desktop/report.pdf'])

    expect(h.copyExternalFiles).not.toHaveBeenCalled()
    expect(h.allowFsScopeDirs).not.toHaveBeenCalled()
  })
})

describe('useOsFileDrop documents library', () => {
  function mount(flat: Array<{ path: string; type: 'file' | 'directory' }> = []) {
    const el = pane('documents')
    const flatNodesRef = {
      current: flat.map((node) => ({ node: { ...node, name: node.path }, level: 0 })),
    }
    document.elementFromPoint = vi.fn(() => el)
    const utils = setup({
      workspacePath: '/work',
      treeRoot: DOCS,
      libraryKind: 'documents',
      getDropPane: () => el,
      flatNodesRef: flatNodesRef as never,
    })
    return { ...utils, pane: el, flatNodesRef }
  }

  async function ready() {
    await waitFor(() => expect(h.handlers.has('tauri://drag-drop')).toBe(true))
  }

  it('imports a file dropped on the empty library into the root and refreshes it', async () => {
    const { expandDirectory, refreshFileTree } = mount()
    await ready()

    await drop(['/Users/me/Desktop/report.pdf'])

    expect(h.allowFsScopeDirs).toHaveBeenCalledWith([
      '/Users/me/Desktop/report.pdf',
      '/Users/me/Desktop',
    ])
    expect(h.allowFsScopeDirs.mock.invocationCallOrder[0]).toBeLessThan(
      h.copyItemWithReason.mock.invocationCallOrder[0],
    )
    expect(h.copyItemWithReason).toHaveBeenCalledWith('/Users/me/Desktop/report.pdf', DOCS)
    expect(h.copyExternalFiles).not.toHaveBeenCalled()
    expect(expandDirectory).toHaveBeenCalledWith(DOCS)
    expect(refreshFileTree).toHaveBeenCalled()
    expect(h.toastSuccess).toHaveBeenCalledWith('Added 1 item(s) to Documents')
    expect(h.toastError).not.toHaveBeenCalled()
  })

  it('imports a folder drop the same way', async () => {
    mount()
    await ready()

    await drop(['/Users/me/Desktop/Contracts'])

    expect(h.copyItemWithReason).toHaveBeenCalledWith('/Users/me/Desktop/Contracts', DOCS)
    expect(h.toastSuccess).toHaveBeenCalledWith('Added 1 item(s) to Documents')
  })

  it('imports a mix of files and folders, including a Linux uri-list', async () => {
    mount()
    await ready()

    await drop([
      '/Users/me/Desktop/report.pdf',
      'file:///home/me/Contracts\r\nfile:///home/me/My%20Notes.txt',
    ])

    expect(h.copyItemWithReason).toHaveBeenCalledWith('/Users/me/Desktop/report.pdf', DOCS)
    expect(h.copyItemWithReason).toHaveBeenCalledWith('/home/me/Contracts', DOCS)
    expect(h.copyItemWithReason).toHaveBeenCalledWith('/home/me/My Notes.txt', DOCS)
    expect(h.toastSuccess).toHaveBeenCalledWith('Added 3 item(s) to Documents')
  })

  it('imports a Windows file URI into the hovered subdirectory', async () => {
    const { pane: el, expandDirectory } = mount([
      { path: `${DOCS}/hr`, type: 'directory' },
    ])
    const row = document.createElement('div')
    row.setAttribute('data-path', `${DOCS}/hr`)
    el.appendChild(row)
    document.elementFromPoint = vi.fn(() => row)
    await ready()

    await drop(['file:///C:/Users/me/Desktop/%E5%90%88%E5%90%8C.pdf'])

    const target = `${DOCS}/hr`
    expect(h.copyItemWithReason).toHaveBeenCalledWith('C:/Users/me/Desktop/合同.pdf', target)
    expect(expandDirectory).toHaveBeenCalledWith(target)
    expect(h.toastSuccess).toHaveBeenCalledWith('Added 1 item(s) to "hr"')
  })

  it('creates a listed-only folder before copying, and keeps listed names reserved', async () => {
    const target = `${DOCS}/hr`
    const prepare = vi.fn(async () => ({
      ok: true as const,
      reservedNames: new Set(['contract.pdf']),
      reservedIn: () => new Set<string>(),
    }))
    const el = pane('documents')
    const row = document.createElement('div')
    row.setAttribute('data-path', target)
    el.appendChild(row)
    document.elementFromPoint = vi.fn(() => row)
    setup({
      workspacePath: '/work',
      treeRoot: DOCS,
      libraryKind: 'documents',
      getDropPane: () => el,
      flatNodesRef: { current: [{ node: { path: target, type: 'directory', name: 'hr' }, level: 0 }] } as never,
      prepareDocumentsDirRef: { current: prepare },
    })
    await ready()

    await drop(['/Users/me/Desktop/contract.pdf'])

    expect(prepare).toHaveBeenCalledWith(target)
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(
      h.copyItemWithReason.mock.invocationCallOrder[0],
    )
    expect(h.copyItemWithReason).toHaveBeenCalledWith(
      '/Users/me/Desktop/contract.pdf',
      target,
      expect.objectContaining({ reservedNames: new Set(['contract.pdf']) }),
    )
  })

  it('does not copy when the listed folder cannot be created locally', async () => {
    const prepare = vi.fn(async () => ({ ok: false as const, reason: 'permission denied' }))
    const el = pane('documents')
    document.elementFromPoint = vi.fn(() => el)
    setup({
      workspacePath: '/work',
      treeRoot: DOCS,
      libraryKind: 'documents',
      getDropPane: () => el,
      prepareDocumentsDirRef: { current: prepare },
    })
    await ready()

    await drop(['/Users/me/Desktop/report.pdf'])

    expect(prepare).toHaveBeenCalledWith(DOCS)
    expect(h.copyItemWithReason).not.toHaveBeenCalled()
    expect(h.toastError).toHaveBeenCalledWith(expect.stringContaining('permission denied'))
  })

  it('ignores a drop that missed the library', async () => {
    mount()
    await ready()
    // The pointer is outside the pane, and the hit-test agrees.
    document.elementFromPoint = vi.fn(() => null)

    await drop(['/Users/me/Desktop/report.pdf'], { x: 900, y: 10 })

    expect(h.copyItemWithReason).not.toHaveBeenCalled()
    expect(h.toastSuccess).not.toHaveBeenCalled()
    expect(h.toastError).not.toHaveBeenCalled()
  })

  it('tells the user when nothing could be imported, and still shows a partial success', async () => {
    const { expandDirectory } = mount()
    await ready()

    h.copyItemWithReason.mockResolvedValue({ ok: false, reason: 'No such file or directory' })
    await drop(['/Users/me/Desktop/gone.pdf'])
    expect(expandDirectory).not.toHaveBeenCalled()
    expect(h.toastError).toHaveBeenCalledWith(expect.stringContaining('Could not find "gone.pdf"'))

    h.toastError.mockClear()
    h.copyItemWithReason
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, reason: 'forbidden path: /secret' })
    await drop(['/Users/me/Desktop/ok.pdf', '/Users/me/Desktop/secret.pdf'])
    expect(expandDirectory).toHaveBeenCalledWith(DOCS)
    expect(h.toastError).toHaveBeenCalledWith(expect.stringContaining('No permission to read "secret.pdf"'))
  })
})

describe('useOsFileDrop knowledge library', () => {
  it('refuses a file drop instead of copying it into the wiki', async () => {
    const el = pane('knowledge')
    document.elementFromPoint = vi.fn(() => el)
    setup({
      workspacePath: '/work',
      treeRoot: '/home/me/.amuxd/teams/t1/shared/team-sync/knowledge',
      libraryKind: 'knowledge',
      getDropPane: () => el,
    })
    await waitFor(() => expect(h.handlers.has('tauri://drag-drop')).toBe(true))

    await drop(['/Users/me/Desktop/note.md'])

    expect(h.copyItemWithReason).not.toHaveBeenCalled()
    expect(h.copyExternalFiles).not.toHaveBeenCalled()
    expect(h.toastError).toHaveBeenCalledWith(
      'The knowledge library does not accept dropped files. Drop them on Documents.',
    )
  })
})