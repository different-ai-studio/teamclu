import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MentionPopover } from '../MentionPopover'
import { useSessionParticipantStore } from '@/stores/session-participant-store'

const unusable = vi.hoisted(() => ({ ids: new Set<string>(['a-restricted']), calls: [] as unknown[][] }))

vi.mock('@/stores/usable-agents-store', () => ({
  useUnusableTeamAgentIds: (...args: unknown[]) => {
    unusable.calls.push(args)
    return unusable.ids
  },
}))
vi.mock('@/stores/session-selection-store', () => ({
  useSessionSelectionStore: (sel: any) => sel({ currentSessionId: 'sess-1' }),
}))
vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: (sel: any) => sel({ team: { id: 'team-1' }, currentMember: { id: 'm-self' } }),
}))
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: any) => sel({ session: { user: { id: 'user-1' } } }),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : k),
  }),
}))

describe('MentionPopover and agent use policies', () => {
  it('does not offer a restricted team agent the member may not use', () => {
    useSessionParticipantStore.setState({
      participantsBySession: {
        'sess-1': [
          { actorId: 'm-1', displayName: 'Alice', avatarUrl: null, isAgent: false },
          { actorId: 'a-open', displayName: '全员助手', avatarUrl: null, isAgent: true },
          { actorId: 'a-restricted', displayName: '财务助手', avatarUrl: null, isAgent: true },
        ],
      },
      loadingBySession: { 'sess-1': false },
      errorBySession: { 'sess-1': null },
      ensureParticipants: vi.fn(async () => {}),
    })
    render(
      <MentionPopover
        open
        onOpenChange={() => {}}
        searchQuery=""
        onSelectMember={vi.fn()}
        onSelectAgent={vi.fn()}
      />,
    )
    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.getByText('全员助手')).toBeInTheDocument()
    expect(screen.queryByText('财务助手')).not.toBeInTheDocument()
    expect(unusable.calls.at(-1)).toEqual(['team-1', true])
  })
})
