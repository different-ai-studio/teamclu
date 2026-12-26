import { beforeEach, describe, expect, it, vi } from 'vitest'

const sessions = vi.hoisted(() => ({
  getSession: vi.fn(),
  setSessionKnowledgeMode: vi.fn(),
}))
vi.mock('@/lib/backend/provider', () => ({ getBackend: () => ({ sessions }) }))

import { useSessionKnowledgeModeStore } from '@/stores/session-knowledge-mode'

const store = () => useSessionKnowledgeModeStore.getState()

describe('session knowledge mode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSessionKnowledgeModeStore.setState({ bySession: {} })
  })

  it('stays unknown on a server without the setting', async () => {
    sessions.getSession.mockResolvedValue({ id: 'a' })
    await store().load('a')
    expect(store().bySession.a).toBeUndefined()
  })
  it('restores the previous mode when saving fails', async () => {
    useSessionKnowledgeModeStore.setState({ bySession: { b: 'auto' } })
    sessions.setSessionKnowledgeMode.mockRejectedValue(new Error('403'))
    const saving = store().setMode('b', 'off')
    expect(store().bySession.b).toBe('off')
    await expect(saving).rejects.toThrow('403')
    expect(store().bySession.b).toBe('auto')
  })
  it('saves a choice that only looks unchanged here', async () => {
    useSessionKnowledgeModeStore.setState({ bySession: { d: 'auto' } })
    sessions.setSessionKnowledgeMode.mockResolvedValue(undefined)
    await store().setMode('d', 'auto')
    expect(sessions.setSessionKnowledgeMode).toHaveBeenCalledWith('d', 'auto')
  })
  it('does not let a slow load undo a newer choice', async () => {
    let answer!: (row: unknown) => void
    sessions.getSession.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    sessions.setSessionKnowledgeMode.mockResolvedValue(undefined)
    const loading = store().load('c')
    await store().setMode('c', 'off')
    answer({ knowledge_mode: 'auto' })
    await loading
    expect(store().bySession.c).toBe('off')
  })
})
