/**
 * 资料库 can be filled without a right-click or a drag.
 *
 * The column header's icon-only Upload file and New folder buttons are what
 * TeamShareListColumn renders above this tree. Upload opens the same add
 * dialog an empty-library right-click opens, for an empty library and for one
 * that already has files. A folder that a teammate uploaded but this machine
 * has not downloaded can take new files: the directory is created locally, the
 * listed files are not downloaded, and a new file is not written onto a
 * listed name.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'

const openDialog = vi.hoisted(() => vi.fn(async () => null as string | string[] | null))
const h = vi.hoisted(() => ({
  listKnownDocuments: vi.fn(async () => [] as { path: string; version: number; size: number }[]),
  fetchDocuments: vi.fn(async () => 1),
}))
const fs = vi.hoisted(() => ({
  exists: vi.fn(async (_path: string) => false),
  mkdir: vi.fn(async (_path: string, _opts?: { recursive?: boolean }) => {}),
  readDir: vi.fn(async (_path: string) => {
    throw new Error('not a directory')
  }),
  readFile: vi.fn(async () => new Uint8Array([9])),
  writeFile: vi.fn(async () => {}),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: string | { defaultValue?: string }) =>
      typeof opts === 'string' ? opts : (opts?.defaultValue ?? key),
  }),
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

vi.mock('@/lib/utils', () => ({
  isTauri: () => true,
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
  copyToClipboard: vi.fn(),
}))

vi.mock('../file-tree/use-os-file-drop', () => ({ useOsFileDrop: () => {} }))
vi.mock('../system-clipboard-files', () => ({
  hasSystemClipboardFiles: vi.fn(async () => false),
  writeSystemClipboardFiles: vi.fn(),
}))
vi.mock('@/lib/daemon/daemon-local-client', () => ({
  listKnownDocuments: (...args: unknown[]) => h.listKnownDocuments(...args),
  fetchDocuments: (...args: unknown[]) => h.fetchDocuments(...args),
}))
vi.mock('@/lib/team/team-permissions', () => ({
  useTeamPermissions: () => ({ canManageTeam: false }),
}))
vi.mock('@/lib/workspace/safe-open-dialog', () => ({
  safeOpenDialog: (...args: unknown[]) => openDialog(...args),
}))
vi.mock('@/lib/fs-scope', () => ({
  allowFsScopeDirs: vi.fn(async () => undefined),
}))
vi.mock('@tauri-apps/plugin-fs', () => fs)
vi.mock('@/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuItem: ({
    children,
    onSelect,
  }: {
    children: React.ReactNode
    onSelect?: (event: Event) => void
  }) => (
    <button
      type="button"
      onClick={(event) => {
        onSelect?.(event.nativeEvent)
      }}
    >
      {children}
    </button>
  ),
  ContextMenuSeparator: () => <hr />,
  ContextMenuShortcut: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}))

vi.mock('@/stores/workspace', () => {
  const state = {
    fileTree: [] as unknown[],
    expandedPaths: new Set<string>(),
    loadingPaths: new Set<string>(),
    selectedFile: null,
    selectedFiles: [] as string[],
    workspacePath: '/work',
    focusedPath: null,
    selectFile: vi.fn(async () => {}),
    selectFileRange: vi.fn(),
    toggleFileSelection: vi.fn(),
    expandDirectory: vi.fn(async () => {}),
    collapseDirectory: vi.fn(),
    setFocusedPath: vi.fn(),
    pushUndo: vi.fn(),
    refreshFileTree: vi.fn(async () => {}),
    revealFile: vi.fn(async () => {}),
    clearSelection: vi.fn(),
    clipboardPaths: [] as string[],
    clipboardMode: null,
    setClipboard: vi.fn(),
    pasteFiles: vi.fn(async () => false),
    externalTrees: {},
  }
  const useWorkspaceStore = Object.assign(
    (sel: (s: typeof state) => unknown) => sel(state),
    {
      getState: () => state,
      setState: vi.fn(),
      subscribe: vi.fn(() => vi.fn()),
    },
  )
  return { useWorkspaceStore }
})

import { FileTree } from '@/components/workspace/FileTree'
import { DocumentsLibraryToolbar } from '@/components/workspace/DocumentsLibraryToolbar'
import { useTeamConflictsStore } from '@/stores/team-conflicts'
import { useCurrentTeamStore } from '@/stores/current-team'
import { useOssSyncStore } from '@/stores/oss-sync'
import type { FileNode } from '@/stores/workspace'

const SYNC = '/home/me/.amuxd/teams/t1/shared/team-sync'
const DOCS = `${SYNC}/documents`

function Library({ nodes }: { nodes: FileNode[] }) {
  const [addRequest, setAddRequest] = React.useState(0)
  const [rootCreating, setRootCreating] = React.useState<'file' | 'folder' | null>(null)
  return (
    <>
      <DocumentsLibraryToolbar
        onUpload={() => setAddRequest((n) => n + 1)}
        onNewFolder={() => setRootCreating('folder')}
      />
      <FileTree
        nodes={nodes}
        rootPath={DOCS}
        libraryAddRequest={addRequest}
        rootCreating={rootCreating}
        onRootCreateConfirm={() => setRootCreating(null)}
        onRootCreateCancel={() => setRootCreating(null)}
        onRootCreateRequest={(kind) => setRootCreating(kind)}
      />
    </>
  )
}

describe('documents library header actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    openDialog.mockResolvedValue(null)
    h.listKnownDocuments.mockResolvedValue([])
    useTeamConflictsStore.setState({ syncRoot: SYNC } as never)
    useCurrentTeamStore.setState({ team: { id: 'team-1' } } as never)
    useOssSyncStore.setState({ lastSyncAt: '2026-12-05T00:00:00Z' })
  })

  it('uploads and creates a folder in an empty library without a right-click or a drag', async () => {
    render(<Library nodes={[]} />)

    expect(screen.getByTestId('documents-upload-file')).toHaveAttribute('aria-label', 'Upload file')
    expect(screen.getByTestId('documents-new-folder')).toHaveAttribute('aria-label', 'New Folder')
    expect(screen.getByTestId('documents-upload-file').textContent).toBe('')
    expect(screen.getByTestId('documents-new-folder').textContent).toBe('')
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(screen.getByTestId('documents-upload-file'))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add files…' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add folder…' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add email folder…' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Add files…' }))
    await waitFor(() => expect(openDialog).toHaveBeenCalledWith({
      multiple: true,
      directory: false,
      title: 'Choose files',
    }))

    fireEvent.click(screen.getByTestId('documents-new-folder'))
    expect(screen.getByDisplayValue('new-folder')).toBeTruthy()
  })

  it('uploads and creates a folder when the library already has files', async () => {
    const nodes: FileNode[] = [
      { name: 'readme.txt', path: `${DOCS}/readme.txt`, type: 'file' },
    ]
    render(<Library nodes={nodes} />)

    expect(screen.getByText('readme.txt')).toBeTruthy()
    expect(screen.getByTestId('documents-upload-file')).toBeTruthy()
    expect(screen.getByTestId('documents-new-folder')).toBeTruthy()

    fireEvent.click(screen.getByTestId('documents-upload-file'))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add folder…' })).toBeTruthy()
    expect(screen.getByText('readme.txt')).toBeTruthy()

    fireEvent.click(screen.getByTestId('documents-new-folder'))
    expect(screen.getByDisplayValue('new-folder')).toBeTruthy()
    expect(screen.getByText('readme.txt')).toBeTruthy()
  })
})

describe('adding into a folder that is not downloaded', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fs.exists.mockResolvedValue(false)
    fs.readDir.mockRejectedValue(new Error('not a directory'))
    fs.readFile.mockResolvedValue(new Uint8Array([9]))
    openDialog.mockResolvedValue(['/tmp/contract.pdf', '/tmp/notes.txt'])
    h.listKnownDocuments.mockResolvedValue([
      { path: 'documents/hr/contract.pdf', version: 3, size: 100 },
      { path: 'documents/hr/old/nested.pdf', version: 1, size: 20 },
    ])
    h.fetchDocuments.mockResolvedValue(1)
    useTeamConflictsStore.setState({ syncRoot: SYNC } as never)
    useCurrentTeamStore.setState({ team: { id: 'team-1' } } as never)
    useOssSyncStore.setState({ lastSyncAt: '2026-12-05T00:00:00Z' })
  })

  it('creates the local directory, copies the new files, and does not touch the listed ones', async () => {
    render(<FileTree nodes={[]} rootPath={DOCS} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Add files…' }))

    await waitFor(() => expect(fs.mkdir).toHaveBeenCalledWith(`${DOCS}/hr`, { recursive: true }))
    await waitFor(() => expect(fs.writeFile).toHaveBeenCalled())

    const written = fs.writeFile.mock.calls.map((call) => call[0] as string)
    expect(written).toContain(`${DOCS}/hr/notes.txt`)
    expect(written).toContain(`${DOCS}/hr/contract copy.pdf`)
    expect(written).not.toContain(`${DOCS}/hr/contract.pdf`)
    expect(written).not.toContain(`${DOCS}/hr/old/nested.pdf`)
    expect(h.fetchDocuments).not.toHaveBeenCalled()
  })
})
