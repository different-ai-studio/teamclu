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

function renderBar(tab: 'documents' | 'knowledge' = 'documents') {
  const onTabChange = vi.fn()
  render(<KnowledgeLibraryTabBar tab={tab} onTabChange={onTabChange} />)
  return { onTabChange }
}

describe('KnowledgeLibraryTabBar', () => {
  it('keeps both Chinese labels on one non-shrinking line', () => {
    renderBar('documents')

    const row = screen.getByTestId('knowledge-library-tabbar')
    expect(row).toHaveClass('shrink-0', 'min-w-0')
    expect(screen.queryByTestId('documents-library-actions')).toBeNull()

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
  })

  it('switches tabs', () => {
    const { onTabChange } = renderBar('documents')

    fireEvent.click(screen.getByTestId('knowledge-tab-knowledge'))
    expect(onTabChange).toHaveBeenCalledWith('knowledge')
  })

  it('still has no add actions on 知识库', () => {
    renderBar('knowledge')
    expect(screen.getByTestId('knowledge-tab-knowledge')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByTestId('documents-library-actions')).toBeNull()
  })
})
