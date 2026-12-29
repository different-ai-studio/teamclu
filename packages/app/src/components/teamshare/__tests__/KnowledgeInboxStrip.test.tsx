import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'

const load = vi.fn()
const openKnowledgeReview = vi.fn()
let items: Array<{ id: string; title: string }> = []

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown, vars?: Record<string, unknown>) => {
      const template =
        typeof fallback === 'string'
          ? fallback
          : ((fallback as { defaultValue?: string } | undefined)?.defaultValue ?? key)
      const values = (typeof fallback === 'object' ? fallback : vars) as
        | Record<string, unknown>
        | undefined
      return template.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(values?.[name] ?? ''))
    },
  }),
}))

vi.mock('@/lib/tabs/knowledge-tabs', () => ({
  openKnowledgeReview: (...args: unknown[]) => openKnowledgeReview(...args),
}))

vi.mock('@/stores/knowledge-inbox', () => ({
  useKnowledgeInboxStore: (sel: (s: { items: typeof items; load: typeof load }) => unknown) =>
    sel({ items, load }),
}))

import { KnowledgeInboxStrip } from '../KnowledgeInboxStrip'

beforeEach(() => {
  load.mockReset()
  openKnowledgeReview.mockReset()
  items = []
})

describe('KnowledgeInboxStrip', () => {
  it('loads the inbox on mount and stays hidden when nothing is pending', async () => {
    const { container } = render(<KnowledgeInboxStrip />)
    await waitFor(() => expect(load).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it('lists pending drafts and opens the review tab', async () => {
    items = [
      { id: 'c1', title: '对账口径' },
      { id: 'c2', title: '' },
    ]
    render(<KnowledgeInboxStrip />)
    expect(screen.getByText('待写入 · 2')).toBeTruthy()
    expect(screen.getByText('未命名')).toBeTruthy()

    fireEvent.click(screen.getByTestId('knowledge-inbox-c1'))
    expect(openKnowledgeReview).toHaveBeenCalledWith('c1', '对账口径')

    fireEvent.click(screen.getByTestId('knowledge-inbox-c2'))
    expect(openKnowledgeReview).toHaveBeenCalledWith('c2', '审稿')
  })

  it('shows at most five pending drafts', () => {
    items = Array.from({ length: 7 }, (_, i) => ({ id: `c${i}`, title: `稿 ${i}` }))
    render(<KnowledgeInboxStrip />)
    expect(screen.getByText('待写入 · 7')).toBeTruthy()
    expect(screen.getByTestId('knowledge-inbox-c0')).toBeTruthy()
    expect(screen.getByTestId('knowledge-inbox-c4')).toBeTruthy()
    expect(screen.queryByTestId('knowledge-inbox-c5')).toBeNull()
  })
})
