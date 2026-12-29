import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({ open: vi.fn(), error: vi.fn(), info: vi.fn() }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}))
vi.mock('sonner', () => ({ toast: { error: mocks.error, info: mocks.info } }))
vi.mock('@/lib/knowledge/knowledge-sources', () => ({
  openKnowledgeSource: mocks.open,
  isDocumentSource: () => false,
}))

import { KnowledgeSources } from '../KnowledgeSources'

const source = { sourceRef: 'kb:1', path: 'a.md', title: '请假', heading: '年假', contentHash: 'h' }

describe('KnowledgeSources', () => {
  beforeEach(() => vi.clearAllMocks())

  it('draws nothing without sources', () => {
    const { container } = render(<KnowledgeSources sources={[]} />)
    expect(container.firstChild).toBeNull()
  })
  it('names the page and section, and opens it', async () => {
    mocks.open.mockResolvedValue('opened')
    render(<KnowledgeSources sources={[source]} />)
    const card = screen.getByTestId('knowledge-source')
    expect(card).toHaveTextContent('请假年假')
    await userEvent.click(card)
    expect(mocks.open).toHaveBeenCalledWith(source)
    expect(mocks.error).not.toHaveBeenCalled()
  })
  it.each([
    ['missing', 'error', '本地没有这份知识，等同步完成后再打开'],
    ['changed', 'info', '回答引用的是当时内容，当前文件已更新'],
  ] as const)('explains %s', async (result, level, message) => {
    mocks.open.mockResolvedValue(result)
    render(<KnowledgeSources sources={[source]} />)
    await userEvent.click(screen.getByTestId('knowledge-source'))
    await waitFor(() => expect(mocks[level]).toHaveBeenCalledWith(message))
  })
})
