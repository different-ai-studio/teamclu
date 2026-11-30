/**
 * An empty 资料库 has no row, so the context menu that adds content never
 * appears. Right-clicking the empty pane opens the add dialog instead.
 * The email action is the same folder picker on every desktop OS; which
 * mailbox directory it opens first is covered in email-folder.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'

const openDialog = vi.fn()
const homeDir = vi.fn(async () => '/home/me')

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: string | { defaultValue?: string }) =>
      typeof opts === 'string' ? opts : (opts?.defaultValue ?? key),
  }),
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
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
  listKnownDocuments: vi.fn(async () => []),
}))
vi.mock('@/lib/team/team-permissions', () => ({
  useTeamPermissions: () => ({ canManageTeam: false }),
}))
vi.mock('@/lib/workspace/safe-open-dialog', () => ({
  safeOpenDialog: (...args: unknown[]) => openDialog(...args),
}))
vi.mock('@tauri-apps/api/path', () => ({
  homeDir: () => homeDir(),
}))
vi.mock('@/lib/fs-scope', () => ({
  allowFsScopeDirs: vi.fn(async () => undefined),
}))

let mockFileTree: unknown[] = []

vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: Object.assign(
    (sel: (s: Record<string, unknown>) => unknown) =>
      sel({
        fileTree: mockFileTree,
        expandedPaths: new Set<string>(),
        loadingPaths: new Set<string>(),
        selectedFile: null,
        selectedFiles: [],
        workspacePath: '/work',
        focusedPath: null,
        selectFile: vi.fn(),
        selectFileRange: vi.fn(),
        toggleFileSelection: vi.fn(),
        expandDirectory: vi.fn(async () => {}),
        collapseDirectory: vi.fn(),
        setFocusedPath: vi.fn(),
        pushUndo: vi.fn(),
        refreshFileTree: vi.fn(async () => {}),
        revealFile: vi.fn(async () => {}),
        clearSelection: vi.fn(),
        clipboardPaths: [],
        clipboardMode: null,
        setClipboard: vi.fn(),
        pasteFiles: vi.fn(async () => false),
      }),
    {
      getState: () => ({
        selectedFiles: [],
        selectedFile: null,
        fileTree: mockFileTree,
        expandedPaths: new Set<string>(),
        clearSelection: vi.fn(),
        setClipboard: vi.fn(),
        clipboardPaths: [],
        clipboardMode: null,
        pasteFiles: vi.fn(async () => false),
        selectFile: vi.fn(async () => {}),
      }),
      subscribe: vi.fn(() => vi.fn()),
      setState: vi.fn(),
    },
  ),
}))

import { FileTree } from '@/components/workspace/FileTree'
import { currentDesktopOs, emailMailboxDefaultDir } from '@/lib/knowledge/email-folder'
import { useTeamConflictsStore } from '@/stores/team-conflicts'

const SYNC = '/home/me/.amuxd/teams/t1/shared/team-sync'

describe('empty library', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFileTree = []
    openDialog.mockResolvedValue(null)
    useTeamConflictsStore.setState({ syncRoot: SYNC } as never)
  })

  it('opens an add dialog when the empty 资料库 is right-clicked', async () => {
    render(<FileTree nodes={[]} rootPath={`${SYNC}/documents`} onRootCreateRequest={vi.fn()} />)

    expect(screen.getByTestId('library-empty')).toBeTruthy()
    expect(screen.getByText('Right-click to add files, a folder, or an email folder.')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.contextMenu(screen.getByTestId('library-empty'))

    expect(await screen.findByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add files…' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add folder…' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add email folder…' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'New File' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'New Folder' })).toBeTruthy()
  })

  it('adds files with the existing file picker and email as a folder picker', async () => {
    render(<FileTree nodes={[]} rootPath={`${SYNC}/documents`} />)

    fireEvent.contextMenu(screen.getByTestId('library-empty'))
    fireEvent.click(await screen.findByRole('button', { name: 'Add files…' }))
    await waitFor(() => expect(openDialog).toHaveBeenCalledWith({
      multiple: true,
      directory: false,
      title: 'Choose files',
    }))

    openDialog.mockClear()
    fireEvent.contextMenu(screen.getByTestId('library-empty'))
    fireEvent.click(await screen.findByRole('button', { name: 'Add folder…' }))
    await waitFor(() => expect(openDialog).toHaveBeenCalledWith({
      multiple: false,
      directory: true,
      title: 'Choose a folder',
    }))

    openDialog.mockClear()
    fireEvent.contextMenu(screen.getByTestId('library-empty'))
    fireEvent.click(await screen.findByRole('button', { name: 'Add email folder…' }))
    await waitFor(() => expect(openDialog).toHaveBeenCalledWith({
      multiple: false,
      directory: true,
      title: 'Choose an email folder',
      // macOS → Mail.app, Windows → Outlook Files, Linux → Thunderbird.
      // email-folder.test.ts pins each of those three paths.
      defaultPath: emailMailboxDefaultDir(currentDesktopOs(), '/home/me'),
    }))
  })

  it('offers a note or a folder on an empty 知识库, and not an email import', async () => {
    const onRootCreateRequest = vi.fn()
    render(
      <FileTree
        nodes={[]}
        rootPath={`${SYNC}/knowledge`}
        onRootCreateRequest={onRootCreateRequest}
      />,
    )

    fireEvent.contextMenu(screen.getByTestId('library-empty'))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add email folder…' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add files…' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'New File' }))
    expect(onRootCreateRequest).toHaveBeenCalledWith('file')
  })

  it('offers folder and email-folder import on a 资料库 directory, on every desktop', async () => {
    // The row menu is how a library that already has folders adds another,
    // including a mailbox. The picker itself is the OS folder dialog, so the
    // same action is what macOS, Windows, and Linux get.
    render(
      <FileTree
        nodes={[{ name: 'hr', path: `${SYNC}/documents/hr`, type: 'directory', children: [] }]}
        rootPath={`${SYNC}/documents`}
      />,
    )
    fireEvent.contextMenu(screen.getByText('hr'))
    expect(await screen.findByText('Add files…')).toBeTruthy()
    expect(screen.getByText('Add folder…')).toBeTruthy()
    expect(screen.getByText('Add email folder…')).toBeTruthy()
  })

  it('does not offer email import on a 知识库 directory', async () => {
    render(
      <FileTree
        nodes={[{ name: 'notes', path: `${SYNC}/knowledge/notes`, type: 'directory', children: [] }]}
        rootPath={`${SYNC}/knowledge`}
      />,
    )
    fireEvent.contextMenu(screen.getByText('notes'))
    expect(await screen.findByText('Add to Agent')).toBeTruthy()
    expect(screen.queryByText('Add email folder…')).toBeNull()
    expect(screen.queryByText('Add folder…')).toBeNull()
    expect(screen.queryByText('Add files…')).toBeNull()
  })

  it('leaves an empty workspace tree without the library dialog', () => {
    useTeamConflictsStore.setState({ syncRoot: null } as never)
    render(<FileTree nodes={[]} />)
    expect(screen.getByText('No files found')).toBeTruthy()
    expect(screen.queryByTestId('library-empty')).toBeNull()
    fireEvent.contextMenu(screen.getByText('No files found'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
