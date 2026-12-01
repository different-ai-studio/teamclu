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
  handlers: new Map<string, (event: unknown) => unknown>(),
  allowFsScopeDirs: vi.fn(async () => {}),
  copyExternalFiles: vi.fn(async () => true),
  toastError: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: unknown) => (typeof fallback === 'string' ? fallback : _key),
  }),
}))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: h.toastError, info: vi.fn() },
}))
vi.mock('@/lib/utils', () => ({ isTauri: () => true }))
vi.mock('@/lib/fs-scope', () => ({ allowFsScopeDirs: h.allowFsScopeDirs }))
vi.mock('../file-tree-operations', () => ({ copyExternalFiles: h.copyExternalFiles }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: unknown) => unknown) => {
    h.handlers.set(name, handler)
    return () => {}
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
      pushUndoRef: { current: vi.fn() as never },
      setDragSourcePath: vi.fn(),
      setDragOverPath: vi.fn(),
      ...overrides,
    }),
  )
  return { ...utils, refreshFileTree, expandDirectory }
}

async function drop(paths: string[]) {
  const handler = h.handlers.get('tauri://drag-drop')
  expect(handler).toBeDefined()
  await handler!({ payload: { paths, position: { x: 10, y: 10 } } })
}

beforeEach(() => {
  // jsdom has no layout engine; the drop handler hit-tests the chat composer.
  document.elementFromPoint = vi.fn(() => null)
  h.handlers.clear()
  h.allowFsScopeDirs.mockClear()
  h.copyExternalFiles.mockClear()
  h.copyExternalFiles.mockResolvedValue(true)
  h.toastError.mockClear()
})

describe('useOsFileDrop external drops', () => {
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
})