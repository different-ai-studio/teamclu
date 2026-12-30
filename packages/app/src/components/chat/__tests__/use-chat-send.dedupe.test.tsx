import * as React from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, renderHook, act } from '@testing-library/react'
import { PromptInputSubmit } from '@/packages/ai/prompt-input-ui'

const mocks = vi.hoisted(() => ({
  resolveCurrentMemberActorId: vi.fn(),
  createSessionShell: vi.fn(),
  resolveLocalDaemonWorkspaceBinding: vi.fn(),
  promoteCreatedSessionToUi: vi.fn(),
  clearActorDraft: vi.fn(),
  clearDraftIdeaId: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, info: vi.fn(), success: vi.fn(), warning: vi.fn() },
}))

vi.mock('@/lib/actor/current-actor', () => ({
  resolveCurrentMemberActorId: mocks.resolveCurrentMemberActorId,
}))

vi.mock('@/lib/session/session-create', () => ({
  createSessionShell: mocks.createSessionShell,
  resolveLocalDaemonWorkspaceBinding: mocks.resolveLocalDaemonWorkspaceBinding,
}))

vi.mock('@/lib/session/promote-created-session', () => ({
  promoteCreatedSessionToUi: mocks.promoteCreatedSessionToUi,
}))

vi.mock('@/lib/session/session-auto-title', () => ({
  markSessionNeedsAutoTitle: vi.fn(),
}))

vi.mock('@/lib/session/session-flow-log', () => ({
  sessionFlowLog: vi.fn(),
  sessionFlowError: vi.fn(),
  summarizeText: () => ({}),
}))

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: {
    getState: () => ({ session: { user: { id: 'user-1' } } }),
  },
}))

vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: {
    getState: () => ({ team: { id: 'team-1' }, currentMember: { id: 'member-1' } }),
  },
}))

vi.mock('@/stores/ui', () => ({
  useUIStore: {
    getState: () => ({
      draftIdeaId: null,
      clearDraftIdeaId: mocks.clearDraftIdeaId,
      clearActorDraft: mocks.clearActorDraft,
      openNewSessionDialog: vi.fn(),
    }),
  },
}))

vi.mock('@/stores/composer-draft-store', () => ({
  UNBOUND_COMPOSER_KEY: '__unbound__',
  hydrateComposerDraftFiles: vi.fn(async () => {}),
  useComposerDraftStore: {
    getState: () => ({
      files: () => [],
      copyOnto: vi.fn(),
      clear: vi.fn(),
    }),
  },
}))

vi.mock('@/stores/agent-model-pick-store', () => ({
  useAgentModelPickStore: {
    getState: () => ({ promoteDraftPicks: vi.fn() }),
  },
}))

vi.mock('@/stores/engaged-agent-store', () => ({
  useEngagedAgentStore: {
    getState: () => ({ setAgents: vi.fn() }),
  },
}))

import { useChatSend } from '../use-chat-send'

describe('useChatSend duplicate session creation guard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resolveCurrentMemberActorId.mockResolvedValue('member-1')
    mocks.resolveLocalDaemonWorkspaceBinding.mockResolvedValue(null)
    mocks.promoteCreatedSessionToUi.mockRejectedValue(new Error('stop-before-send'))
  })

  it('ignores repeated draft submits while createSessionShell is in flight and recovers after failure', async () => {
    let rejectShell!: (err: Error) => void
    mocks.createSessionShell
      .mockImplementationOnce(() => new Promise((_res, rej) => { rejectShell = rej }))
      .mockRejectedValueOnce(new Error('second-fail'))

    const startingHistory: boolean[] = []
    const setWelcomeSessionStarting = vi.fn((next: React.SetStateAction<boolean>) => {
      if (typeof next === 'boolean') startingHistory.push(next)
    })

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { result } = renderHook(() =>
        useChatSend({
          t: ((_k: string, fallback?: string) => fallback ?? _k) as never,
          activeSessionId: null,
          displaySessionId: null,
          setDisplaySessionId: vi.fn(),
          setSessionFadeOpacity: vi.fn(),
          draftPreselectedActor: { id: 'agent-1', displayName: 'Bot', kind: 'agent' },
          clearSessionError: vi.fn(),
          engagedAgents: [],
          engagedUiEntries: [],
          sheetTeamId: 'team-1',
          welcomeQuickChatAgent: null,
          setWelcomeSessionStarting,
          messageListRef: { current: null },
        }),
      )

      // Fire 3 submits concurrently while the first network request is pending.
      const p1 = result.current.handleSubmit({ text: 'hello', files: [], mentions: [] })
      const p2 = result.current.handleSubmit({ text: 'hello', files: [], mentions: [] })
      const p3 = result.current.handleSubmit({ text: 'hello', files: [], mentions: [] })

      await Promise.all([p2, p3])

      // Wait until the first request reaches createSessionShell.
      await vi.waitFor(() => {
        expect(mocks.createSessionShell).toHaveBeenCalledTimes(1)
      })
      // Concurrent duplicates must not prematurely clear welcomeSessionStarting.
      expect(startingHistory).toEqual([true])

      rejectShell(new Error('network timeout'))
      await p1

      expect(startingHistory).toEqual([true, false])

      // After failure, a new submit is allowed again.
      await act(async () => {
        await result.current.handleSubmit({ text: 'retry', files: [], mentions: [] })
      })
      expect(mocks.createSessionShell).toHaveBeenCalledTimes(2)
      expect(startingHistory).toEqual([true, false, true, false])
    } finally {
      consoleError.mockRestore()
    }
  })
})

describe('PromptInputSubmit submitted state', () => {
  it('disables the button and renders a spinner while status is submitted', () => {
    const { rerender } = render(<PromptInputSubmit status="submitted" />)
    const btn = screen.getByRole('button')
    expect(btn).toBeDisabled()
    expect(btn.querySelector('.animate-spin')).not.toBeNull()

    rerender(<PromptInputSubmit status="ready" />)
    expect(btn).not.toBeDisabled()
    expect(btn.querySelector('.animate-spin')).toBeNull()
  })
})
