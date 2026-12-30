import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import type { QuickChatState } from '@/hooks/use-quick-chat-readiness'

const h = vi.hoisted(() => ({
  state: { kind: 'loading' } as QuickChatState,
  createQuickSession: vi.fn(async () => ({ ok: true as const, agentDisplayName: 'Bot' })),
}))

vi.mock('@/hooks/use-quick-chat-readiness', () => ({
  useQuickChatReadiness: () => h.state,
}))
vi.mock('@/lib/session/create-quick-session', () => ({
  createQuickSession: h.createQuickSession,
  describeQuickSessionFailure: () => ({ title: 'x', description: 'y' }),
}))
vi.mock('@/components/sidebar/NewChatSplitButton', () => ({
  NewChatSplitButton: ({
    creating,
    onPrimaryClick,
  }: {
    creating: boolean
    onPrimaryClick: () => void
  }) => (
    <button
      type="button"
      data-testid="quick-new-chat"
      data-creating={creating ? 'true' : 'false'}
      onClick={onPrimaryClick}
    />
  ),
}))
vi.mock('@/components/sidebar/ContactsNavEntry', () => ({ ContactsNavEntry: () => null }))
vi.mock('@/components/sidebar/AppsNavSection', () => ({ AppsNavSection: () => null }))
vi.mock('@/components/sidebar/PinnedAgentsNavSection', () => ({ PinnedAgentsNavSection: () => null }))
vi.mock('@/lib/config/remote-features', () => ({ useFeatures: () => ({ apps: true }) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

import { NavRail } from '../NavRail'

describe('NavRail quick new chat', () => {
  beforeEach(() => {
    h.createQuickSession.mockReset()
    h.createQuickSession.mockResolvedValue({ ok: true as const, agentDisplayName: 'Bot' })
  })

  // On a cold start the background resolve runs for 1–1.5 s after the button
  // paints. A click in that window used to be dropped; it now resolves the
  // agent itself.
  it('starts a chat while the agent is still resolving', () => {
    h.state = { kind: 'loading' }
    render(<NavRail />)
    fireEvent.click(screen.getByTestId('quick-new-chat'))
    expect(h.createQuickSession).toHaveBeenCalledWith(null)
  })

  it('uses the resolved agent once ready', () => {
    const target = { agentId: 'a1', displayName: 'Bot', source: 'local' as const }
    h.state = { kind: 'ready', target }
    render(<NavRail />)
    fireEvent.click(screen.getByTestId('quick-new-chat'))
    expect(h.createQuickSession).toHaveBeenCalledWith(target)
  })

  it.each(['no_team', 'no_agent'] as const)('does nothing when quick chat is %s', (kind) => {
    h.state = { kind }
    render(<NavRail />)
    fireEvent.click(screen.getByTestId('quick-new-chat'))
    expect(h.createQuickSession).not.toHaveBeenCalled()
  })

  it('ignores repeated rapid clicks and shortcuts while quick session is in flight, then recovers', async () => {
    const target = { agentId: 'a1', displayName: 'Bot', source: 'local' as const }
    h.state = { kind: 'ready', target }
    let resolveFirst!: (v: { ok: true; agentDisplayName: string }) => void
    h.createQuickSession
      .mockImplementationOnce(() => new Promise((res) => { resolveFirst = res }))
      .mockResolvedValueOnce({ ok: true as const, agentDisplayName: 'Bot' })

    render(<NavRail />)
    const btn = screen.getByTestId('quick-new-chat')

    fireEvent.click(btn)
    fireEvent.click(btn)
    fireEvent.keyDown(document, { key: 'n', metaKey: true })

    expect(h.createQuickSession).toHaveBeenCalledTimes(1)
    expect(btn).toHaveAttribute('data-creating', 'true')

    resolveFirst({ ok: true, agentDisplayName: 'Bot' })
    await waitFor(() => expect(btn).toHaveAttribute('data-creating', 'false'))

    fireEvent.click(btn)
    expect(h.createQuickSession).toHaveBeenCalledTimes(2)
  })
})
