import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import React from 'react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string | { defaultValue?: string }) =>
      typeof fallback === 'string' ? fallback : (fallback?.defaultValue ?? _key),
  }),
}))

vi.mock('@/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="context-menu">{children}</div>
  ),
  ContextMenuItem: ({
    children,
    onSelect,
  }: {
    children: React.ReactNode
    onSelect?: (event: Event) => void
  }) => (
    <button
      type="button"
      data-testid="context-menu-item"
      onClick={() => onSelect?.(new Event('select'))}
    >
      {children}
    </button>
  ),
  ContextMenuSeparator: () => <hr />,
  ContextMenuShortcut: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}))

import { FileTreeItem, type FileTreeItemProps } from '../FileTreeNode'

function baseProps(overrides: Partial<FileTreeItemProps> = {}): FileTreeItemProps {
  return {
    node: {
      name: 'guide',
      path: '/sync/knowledge/_partner/betly/guide',
      type: 'directory',
      children: [],
    },
    level: 0,
    isSelected: false,
    isFocused: false,
    isExpanded: false,
    isLoading: false,
    isRenaming: false,
    isDragOver: false,
    onCollapseCompacted: vi.fn(),
    onSelectFile: vi.fn(),
    onSelectFileRange: vi.fn(),
    onToggleFileSelection: vi.fn(),
    onExpandDirectory: vi.fn(),
    onCollapseDirectory: vi.fn(),
    onNewFile: vi.fn(),
    onNewFolder: vi.fn(),
    onRename: vi.fn(),
    onRenameConfirm: vi.fn(),
    onRenameCancel: vi.fn(),
    onDelete: vi.fn(),
    onCopyPath: vi.fn(),
    onCopyRelativePath: vi.fn(),
    onReveal: vi.fn(),
    onOpenDefault: vi.fn(),
    onOpenTerminal: vi.fn(),
    onAddToAgent: vi.fn(),
    onDragStart: vi.fn(),
    onDragOver: vi.fn(),
    onDragLeave: vi.fn(),
    onDragEnd: vi.fn(),
    onDrop: vi.fn(),
    onCut: vi.fn(),
    onCopy: vi.fn(),
    onPaste: vi.fn(),
    onDuplicate: vi.fn(),
    hasClipboard: true,
    isClipboardCut: false,
    clipboardPaths: [],
    ...overrides,
  }
}

describe('FileTreeItem partner read-only mount', () => {
  it('shows friendly title, neutral managed badge, Copy to Team Knowledge, and hides mutations', () => {
    const onCopyToTeamKnowledge = vi.fn()
    render(
      <FileTreeItem
        {...baseProps({
          localizedName: 'Betly 官方手册',
          partnerOwned: true,
          partnerManagedBadge: true,
          disallowCreate: true,
          isTeamKnowledge: false,
          onCopyToTeamKnowledge,
        })}
      />,
    )

    const row = screen.getByTestId('file-tree-item')
    expect(row.getAttribute('draggable')).toBe('false')
    expect(row.textContent).toContain('Betly 官方手册')

    const badge = screen.getByTestId('file-tree-partner-badge')
    expect(badge.className).not.toContain('coral')

    const menu = screen.getByTestId('context-menu')
    expect(menu.textContent).toContain('Copy to Team Knowledge')
    expect(menu.textContent).toContain('Add to Agent')
    expect(menu.textContent).toContain('Copy')
    expect(menu.textContent).not.toContain('New File')
    expect(menu.textContent).not.toContain('New Folder')
    expect(menu.textContent).not.toContain('Rename')
    expect(menu.textContent).not.toContain('Delete')
    expect(menu.textContent).not.toContain('Cut')
    expect(menu.textContent).not.toContain('Duplicate')
    expect(menu.textContent).not.toContain('Paste')
    expect(menu.textContent).not.toContain('Show the cloud version')
  })

  it('hides version history and mutations for partner read-only files', () => {
    render(
      <FileTreeItem
        {...baseProps({
          node: {
            name: 'metrics.md',
            path: '/sync/knowledge/_partner/betly/guide/metrics.md',
            type: 'file',
          },
          partnerOwned: true,
          partnerManagedBadge: false,
          isTeamKnowledge: false,
          onCopyToTeamKnowledge: vi.fn(),
        })}
      />,
    )

    expect(screen.queryByTestId('file-tree-partner-badge')).toBeNull()
    const menu = screen.getByTestId('context-menu')
    expect(menu.textContent).toContain('Copy to Team Knowledge')
    expect(menu.textContent).not.toContain('Version history')
    expect(menu.textContent).not.toContain('Rename')
    expect(menu.textContent).not.toContain('Delete')
  })
})
