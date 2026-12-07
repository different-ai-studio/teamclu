import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MessageFeedback } from '../MessageFeedback'
import {
  armFeedbackNudge,
  clearFeedbackNudge,
} from '@/lib/messages/feedback-nudge'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock('@/stores/telemetry', () => ({
  useTelemetryStore: (
    selector: (s: {
      setFeedback: () => Promise<void>
      removeFeedback: () => Promise<void>
      feedbackCache: Map<string, string>
    }) => unknown,
  ) =>
    selector({
      setFeedback: vi.fn(async () => {}),
      removeFeedback: vi.fn(async () => {}),
      feedbackCache: new Map(),
    }),
}))

describe('MessageFeedback', () => {
  beforeEach(() => {
    clearFeedbackNudge()
  })

  afterEach(() => {
    cleanup()
  })

  it('plays the nudge animation once after a 1s delay for a live latest reply', () => {
    vi.useFakeTimers()
    armFeedbackNudge('msg-live')
    const { unmount } = render(
      <MessageFeedback sessionId="s1" messageId="msg-live" alwaysVisible />,
    )

    const up = screen.getByLabelText('chat.feedback.goodResponse')
    const down = screen.getByLabelText('chat.feedback.poorResponse')
    expect(up.className).not.toContain('message-feedback-nudge')

    // Survive a StrictMode-style remount: delay cleanup must not eat the arm.
    unmount()
    render(
      <MessageFeedback sessionId="s1" messageId="msg-live" alwaysVisible />,
    )

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.getByLabelText('chat.feedback.goodResponse').className).toContain(
      'message-feedback-nudge',
    )
    expect(screen.getByLabelText('chat.feedback.poorResponse').className).toContain(
      'message-feedback-nudge-delay',
    )
    vi.useRealTimers()
  })

  it('does not nudge on remount when the live arm was already cleared', () => {
    render(
      <MessageFeedback sessionId="s1" messageId="msg-history" alwaysVisible />,
    )

    const up = screen.getByLabelText('chat.feedback.goodResponse')
    expect(up.className).not.toContain('message-feedback-nudge')
  })
})
