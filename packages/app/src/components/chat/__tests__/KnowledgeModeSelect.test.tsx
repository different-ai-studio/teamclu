import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  setSessionKnowledgeMode: vi.fn(),
  toastError: vi.fn(),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}))
vi.mock('@/lib/backend/provider', () => ({ getBackend: () => ({ sessions: mocks }) }))
vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }))
vi.mock('@/lib/config/solo-build', () => ({ isSoloBuild: () => false }))

import { KnowledgeModeSelect } from '../KnowledgeModeSelect'
import { useSessionKnowledgeModeStore } from '@/stores/session-knowledge-mode'

describe('KnowledgeModeSelect', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSessionKnowledgeModeStore.setState({ bySession: {} })
    mocks.getSession.mockResolvedValue({ knowledge_mode: 'auto' })
  })

  it('shows nothing until the server answers with a mode', async () => {
    mocks.getSession.mockResolvedValue({})
    const { container } = render(<KnowledgeModeSelect sessionId="s1" />)
    await waitFor(() => expect(mocks.getSession).toHaveBeenCalled())
    expect(container.firstChild).toBeNull()
  })
  it('switches the session off', async () => {
    mocks.setSessionKnowledgeMode.mockResolvedValue(undefined)
    render(<KnowledgeModeSelect sessionId="s2" />)
    await userEvent.click(await screen.findByTestId('knowledge-mode-trigger'))
    await userEvent.click(await screen.findByTestId('knowledge-mode-off'))
    expect(mocks.setSessionKnowledgeMode).toHaveBeenCalledWith('s2', 'off')
    expect(screen.getByTestId('knowledge-mode-trigger')).toHaveTextContent('知识库 · 关闭')
  })
  it('shows what someone else chose once the menu is opened', async () => {
    render(<KnowledgeModeSelect sessionId="s4" />)
    const trigger = await screen.findByTestId('knowledge-mode-trigger')
    expect(trigger).toHaveTextContent('知识库 · 自动')
    mocks.getSession.mockResolvedValue({ knowledge_mode: 'off' })
    await userEvent.click(trigger)
    await waitFor(() => expect(trigger).toHaveTextContent('知识库 · 关闭'))
  })
  it('goes back and says so when saving fails', async () => {
    mocks.setSessionKnowledgeMode.mockRejectedValue(new Error('offline'))
    render(<KnowledgeModeSelect sessionId="s3" />)
    await userEvent.click(await screen.findByTestId('knowledge-mode-trigger'))
    await userEvent.click(await screen.findByTestId('knowledge-mode-off'))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
    expect(screen.getByTestId('knowledge-mode-trigger')).toHaveTextContent('知识库 · 自动')
  })
})
