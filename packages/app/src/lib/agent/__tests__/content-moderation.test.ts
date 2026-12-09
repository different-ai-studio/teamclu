import { describe, expect, it } from 'vitest'
import {
  CONTENT_MODERATION_ERROR_NAME,
  isContentModerationError,
} from '@/lib/agent/content-moderation'
import {
  agentTurnErrorDisplay,
  classifyAgentTurnErrorName,
  isPersistentSessionTurnError,
} from '@/lib/agent/agent-turn-error'

const t = ((key: string, fallback?: string) => fallback ?? key) as never

describe('isContentModerationError', () => {
  it.each([
    '400 Output data may contain inappropriate content.',
    '400: {"error":{"code":"upstream_content_blocked","message":"…"}}',
    '{"error":{"code":"content_filter","message":"blocked"}}',
    '{"code":"DataInspectionFailed","message":"…"}',
    'Response may contain sensitive content',
    '{"error":{"code":"moderation_blocked"}}',
  ])('recognises %s', (text) => {
    expect(isContentModerationError('model provider error', text)).toBe(true)
  })

  it.each([
    '',
    '400 missing required parameter: messages',
    '402: {"code":"insufficient_credits"}',
    '503 upstream unavailable',
  ])('ignores %s', (text) => {
    expect(isContentModerationError('model provider error', text)).toBe(false)
  })
})

describe('moderation turn errors (#2146)', () => {
  const detail = '400 Output data may contain inappropriate content.'

  it('get their own error name, ahead of the generic ProviderError', () => {
    expect(classifyAgentTurnErrorName('model provider error', detail)).toBe(
      CONTENT_MODERATION_ERROR_NAME,
    )
    expect(isPersistentSessionTurnError(CONTENT_MODERATION_ERROR_NAME)).toBe(true)
  })

  it('show a sentence that does not tell the user to retry, without the vendor English', () => {
    const shown = agentTurnErrorDisplay('model provider error', detail, t)
    expect(shown.detail).toBe('')
    expect(shown.message).toMatch(/content moderation/)
    expect(shown.message).not.toMatch(/inappropriate content/)
    expect(shown.message).not.toMatch(/please retry/i)
  })

  it('leave a credit refusal classified as a credit refusal', () => {
    expect(
      classifyAgentTurnErrorName('model provider error', '402: {"code":"insufficient_credits"}'),
    ).toBe('InsufficientCreditsError')
  })
})
