/**
 * The documents column is 280px. Upload and new-folder used to share this
 * row, and the 资料库 / 知识库 chips shrank until each Chinese label wrapped
 * inside its own background. The actions now live in the column header, so
 * this row is only the two tabs, each kept on one line.
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key),
  }),
}))

import { KnowledgeLibraryTabBar } from '@/components/workspace/KnowledgeLibraryTabBar'

function renderBar(tab: 'documents' | 'knowledge' | 'memory' = 'documents') {
  const onTabChange = vi.fn()
  render(<KnowledgeLibraryTabBar tab={tab} onTabChange={onTabChange} />)
  return { onTabChange }
}

describe('KnowledgeLibraryTabBar', () => {
  it('keeps all Chinese tab labels on one non-shrinking line', () => {
    renderBar('documents')

    const row = screen.getByTestId('knowledge-library-tabbar')
    expect(row).toHaveClass('shrink-0', 'min-w-0')
    expect(screen.queryByTestId('documents-library-actions')).toBeNull()

    const tabs = screen.getByRole('group', { name: '资料库、知识库与记忆' })
    expect(tabs).toHaveClass('shrink-0', 'flex-nowrap')
    expect(tabs.className).not.toMatch(/\bmin-w-0\b|\bflex-1\b|\bflex-wrap\b/)

    const documents = screen.getByTestId('knowledge-tab-documents')
    const knowledge = screen.getByTestId('knowledge-tab-knowledge')
    const memory = screen.getByTestId('knowledge-tab-memory')
    expect(documents).toHaveTextContent('资料库')
    expect(knowledge).toHaveTextContent('知识库')
    expect(memory).toHaveTextContent('记忆')
    expect(documents).toHaveClass('whitespace-nowrap', 'shrink-0')
    expect(knowledge).toHaveClass('whitespace-nowrap', 'shrink-0')
    expect(memory).toHaveClass('whitespace-nowrap', 'shrink-0')
    expect(documents).toHaveAttribute('aria-pressed', 'true')
    expect(knowledge).toHaveAttribute('aria-pressed', 'false')
    expect(memory).toHaveAttribute('aria-pressed', 'false')
  })

  it('switches tabs', () => {
    const { onTabChange } = renderBar('documents')

    fireEvent.click(screen.getByTestId('knowledge-tab-knowledge'))
    expect(onTabChange).toHaveBeenCalledWith('knowledge')

    fireEvent.click(screen.getByTestId('knowledge-tab-memory'))
    expect(onTabChange).toHaveBeenCalledWith('memory')
  })

  it('still has no add actions on 知识库 or 记忆', () => {
    renderBar('knowledge')
    expect(screen.getByTestId('knowledge-tab-knowledge')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByTestId('documents-library-actions')).toBeNull()
  })
})
