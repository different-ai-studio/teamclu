import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({ health: vi.fn(), selectFile: vi.fn() }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, opts?: Record<string, unknown>) =>
      (fallback ?? key).replace('{{count}}', String(opts?.count)),
  }),
}))
vi.mock('@/lib/knowledge/inbox-client', () => ({ getKnowledgeHealth: mocks.health }))
vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: (sel: (s: unknown) => unknown) => sel({ selectFile: mocks.selectFile }),
}))

import { KnowledgeStaleStrip } from '../KnowledgeStaleStrip'

describe('KnowledgeStaleStrip', () => {
  beforeEach(() => vi.clearAllMocks())

  it('stays out of the way when nothing is stale', async () => {
    mocks.health.mockResolvedValue({ staleRunbooks: 0, staleUpdatedPages: 0, stalePages: [] })
    const { container } = render(<KnowledgeStaleStrip vaultRoot="/v" />)
    await waitFor(() => expect(mocks.health).toHaveBeenCalled())
    expect(container.firstChild).toBeNull()
  })
  it('lists the pages and opens one', async () => {
    mocks.health.mockResolvedValue({
      staleRunbooks: 1,
      staleUpdatedPages: 2,
      stalePages: [{ path: '40-runbooks/a.md', title: '值班', date: '2026-01-01', days: 359 }],
    })
    render(<KnowledgeStaleStrip vaultRoot="/v" />)
    await userEvent.click(await screen.findByText('可能过期 · 3'))
    expect(screen.getByText('还有 2 页')).toBeTruthy()
    await userEvent.click(screen.getByText('值班'))
    expect(mocks.selectFile).toHaveBeenCalledWith('/v/40-runbooks/a.md')
  })
})
