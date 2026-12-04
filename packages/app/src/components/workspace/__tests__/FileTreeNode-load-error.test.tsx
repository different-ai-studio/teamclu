/**
 * A folder whose listing failed must not look like an empty folder (#2154):
 * the row carries an error marker and a retry that re-lists it, rather than
 * collapsing it the way a click on the row would.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { FileTreeItem, type FileTreeItemProps } from '../FileTreeNode'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fallback?: unknown, opts?: Record<string, unknown>) =>
      typeof fallback === 'string'
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(opts?.[k] ?? ''))
        : _k,
  }),
}))

vi.mock('@/stores/oss-sync', () => ({ useOssSyncStore: () => undefined }))
vi.mock('@/stores/team-conflicts', () => ({ useTeamConflictsStore: () => undefined }))
vi.mock('@/stores/ui', () => ({ useUIStore: () => undefined }))

function props(overrides: Partial<FileTreeItemProps> = {}): FileTreeItemProps {
  const noop = () => {}
  return {
    node: { name: 'projects', path: '/ws/projects', type: 'directory', children: [] },
    level: 0,
    isExpanded: true,
    isSelected: false,
    isLoading: false,
    onSelectFile: noop,
    onSelectFileRange: noop,
    onToggleFileSelection: noop,
    onExpandDirectory: noop,
    onCollapseDirectory: noop,
    onNewFile: noop,
    onNewFolder: noop,
    onRename: noop,
    onRenameConfirm: noop,
    onRenameCancel: noop,
    onDelete: noop,
    onCopyPath: noop,
    onCopyRelativePath: noop,
    onReveal: noop,
    onOpenDefault: noop,
    onOpenTerminal: noop,
    onAddToAgent: noop,
    onDragStart: noop,
    onDragOver: noop,
    onDragLeave: noop,
    onDragEnd: noop,
    onDrop: noop,
    onCut: noop,
    onCopy: noop,
    onPaste: noop,
    onDuplicate: noop,
    ...overrides,
  } as unknown as FileTreeItemProps
}

describe('FileTreeItem load error', () => {
  it('a folder that listed fine carries no marker', () => {
    render(<FileTreeItem {...props()} />)
    expect(screen.queryByTestId('file-tree-folder-load-error')).toBeNull()
    expect(screen.queryByText('Retry')).toBeNull()
  })

  it('marks a folder whose listing failed, with the reason on hover', () => {
    render(<FileTreeItem {...props({ loadError: 'Access is denied' })} />)
    expect(screen.getByTestId('file-tree-folder-load-error')).toBeTruthy()
    expect(
      screen.getByTitle("Couldn't load this folder: Access is denied"),
    ).toBeTruthy()
  })

  it('retry re-lists the folder instead of collapsing it', () => {
    const onExpandDirectory = vi.fn()
    const onCollapseDirectory = vi.fn()
    render(
      <FileTreeItem
        {...props({ loadError: 'Access is denied', onExpandDirectory, onCollapseDirectory })}
      />,
    )

    fireEvent.click(screen.getByText('Retry'))

    expect(onExpandDirectory).toHaveBeenCalledWith('/ws/projects')
    expect(onCollapseDirectory).not.toHaveBeenCalled()
  })

  it('shows the spinner, not the error, while a retry is loading', () => {
    render(<FileTreeItem {...props({ loadError: 'Access is denied', isLoading: true })} />)
    expect(screen.queryByTestId('file-tree-folder-load-error')).toBeNull()
    expect(screen.queryByText('Retry')).toBeNull()
  })

  it('a file never carries the marker', () => {
    render(
      <FileTreeItem
        {...props({
          node: { name: 'a.md', path: '/ws/a.md', type: 'file' },
          loadError: 'stale',
        })}
      />,
    )
    expect(screen.queryByTestId('file-tree-folder-load-error')).toBeNull()
  })
})
