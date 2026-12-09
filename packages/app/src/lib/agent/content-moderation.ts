/**
 * Recognise a model provider's content-moderation refusal inside a turn error.
 *
 * Domestic providers (DeepSeek, DashScope and relays in front of them) answer
 * 400 "Output data may contain inappropriate content." when their filter
 * blocks a completion — often ordinary business content. Retrying the same
 * content is blocked again, so the generic "provider error, please retry"
 * notice is the wrong advice (#2146).
 *
 * A `failover` tier of the AI gateway moves to its next route on these and,
 * with no route left, answers `upstream_content_blocked`. A single-route tier
 * passes the vendor's own words through, so those are matched too.
 *
 * The daemon stamps `metadata.failure_reason: "content_moderation"` on the
 * failed AGENT_REPLY. Twins: `apps/daemon/src/runtime/content_moderation.rs`
 * and `MODERATION_TEXT` in `services/ai-gateway/src/key-pool.ts`; keep the
 * three in step.
 */

/** Daemon `metadata.failure_reason` for a moderation block. */
export const CONTENT_MODERATION_REASON = 'content_moderation'

/** `SessionErrorEvent.error.name` for a moderation block. */
export const CONTENT_MODERATION_ERROR_NAME = 'ContentModerationError'

/** Compared with case and `_`, `-`, whitespace removed. */
const MARKERS = [
  'upstreamcontentblocked',
  'inappropriatecontent',
  'contentfilter',
  'datainspection',
  'sensitivecontent',
  'moderationblocked',
  'moderationrejected',
  'moderationfailed',
]

/** True when any of `texts` is a provider content-moderation refusal. */
export function isContentModerationError(...texts: Array<string | null | undefined>): boolean {
  const blob = texts.filter(Boolean).join('\n')
  if (!blob) return false
  const squashed = blob.replace(/[\s_-]+/g, '').toLowerCase()
  return MARKERS.some((m) => squashed.includes(m))
}
