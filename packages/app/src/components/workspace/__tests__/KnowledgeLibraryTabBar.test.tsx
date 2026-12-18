/**
 * The documents column is 280px. Labeled add actions used to take the row,
 * and the 资料库 / 知识库 chips shrank until each Chinese label wrapped inside
 * its own background. The tabs stay one line; the actions wrap as a group.
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key),
  }),
}))

import { KnowledgeLibraryTabBar } from '@/components/workspace/KnowledgeLibraryTabBar'

function renderBar(tab: 'documents' | 'knowledge' = 'documents') {
  const onTabChange = vi.fn()
  const onUpload = vi.fn()
  const onNewFolder = vi.fn()
  render(
    <KnowledgeLibraryTabBar
      tab={tab}
      onTabChange={onTabChange}
      onUpload={onUpload}
      onNewFolder={onNewFolder}
    />,
  )
  return { onTabChange, onUpload, onNewFolder }
}

describe('KnowledgeLibraryTabBar', () => {
  it('keeps both Chinese labels on one non-shrinking line beside wrapping actions', () => {
    renderBar('documents')

    const row = screen.getByTestId('knowledge-library-tabbar')
    expect(row).toHaveClass('flex-wrap', 'justify-between', 'shrink-0', 'min-w-0')

    const tabs = screen.getByRole('group', { name: '资料库与知识库' })
    expect(tabs).toHaveClass('shrink-0', 'flex-nowrap')
    expect(tabs.className).not.toMatch(/\bmin-w-0\b|\bflex-1\b|\bflex-wrap\b/)

    const documents = screen.getByTestId('knowledge-tab-documents')
    const knowledge = screen.getByTestId('knowledge-tab-knowledge')
    expect(documents).toHaveTextContent('资料库')
    expect(knowledge).toHaveTextContent('知识库')
    expect(documents).toHaveClass('whitespace-nowrap', 'shrink-0')
    expect(knowledge).toHaveClass('whitespace-nowrap', 'shrink-0')
    expect(documents).toHaveAttribute('aria-pressed', 'true')
    expect(knowledge).toHaveAttribute('aria-pressed', 'false')

    const actions = screen.getByTestId('documents-library-actions')
    expect(actions).toHaveClass('max-w-full', 'shrink-0', 'flex-wrap')
    const upload = screen.getByTestId('documents-upload-file')
    const folder = screen.getByTestId('documents-new-folder')
    expect(upload).toHaveTextContent('Upload file')
    expect(folder).toHaveTextContent('New Folder')
    expect(upload).toHaveClass('whitespace-nowrap')
    expect(folder).toHaveClass('whitespace-nowrap')
  })

  it('switches tabs and runs the add actions', () => {
    const { onTabChange, onUpload, onNewFolder } = renderBar('documents')

    fireEvent.click(screen.getByTestId('knowledge-tab-knowledge'))
    expect(onTabChange).toHaveBeenCalledWith('knowledge')

    fireEvent.click(screen.getByTestId('documents-upload-file'))
    fireEvent.click(screen.getByTestId('documents-new-folder'))
    expect(onUpload).toHaveBeenCalledOnce()
    expect(onNewFolder).toHaveBeenCalledOnce()
  })

  it('hides the add actions on 知识库', () => {
    renderBar('knowledge')
    expect(screen.getByTestId('knowledge-tab-knowledge')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByTestId('documents-library-actions')).toBeNull()
  })
})
