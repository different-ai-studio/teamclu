import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ThumbsUp, ThumbsDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useTelemetryStore } from '@/stores/telemetry'
import type { FeedbackRating } from '@/lib/telemetry/types'
import {
  peekFeedbackNudge,
  takeFeedbackNudge,
} from '@/lib/messages/feedback-nudge'

interface MessageFeedbackProps {
  sessionId: string
  messageId: string
  /** Keep thumbs visible without requiring message hover (e.g. latest agent reply). */
  alwaysVisible?: boolean
}

const feedbackBtnBase =
  'inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] bg-transparent transition-colors hover:bg-selected'

/** Wait after the reply lands before the wiggle, so the text settles first. */
const NUDGE_DELAY_MS = 1000
/** Match `.message-feedback-nudge` duration (+ small buffer). */
const NUDGE_MS = 1100

export function MessageFeedback({ sessionId, messageId, alwaysVisible = false }: MessageFeedbackProps) {
  const { t } = useTranslation()
  const setFeedback = useTelemetryStore((s) => s.setFeedback)
  const removeFeedback = useTelemetryStore((s) => s.removeFeedback)
  const feedbackCache = useTelemetryStore((s) => s.feedbackCache)

  const currentRating = feedbackCache.get(messageId) as FeedbackRating | undefined
  const [clickPop, setClickPop] = React.useState<FeedbackRating | null>(null)
  const [nudge, setNudge] = React.useState(false)
  const popTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const nudgeDelayTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const nudgeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => {
    return () => {
      if (popTimerRef.current) clearTimeout(popTimerRef.current)
    }
  }, [])

  const isRated = currentRating !== undefined

  // Live completion only: armed when AGENT_REPLY lands via append/replace;
  // cleared on history `setMessages` (refresh). Peek during the delay so
  // React StrictMode's effect remount does not consume the nudge early.
  React.useEffect(() => {
    if (!alwaysVisible || isRated) return
    if (peekFeedbackNudge() !== messageId) return

    if (nudgeDelayTimerRef.current) clearTimeout(nudgeDelayTimerRef.current)
    if (nudgeTimerRef.current) clearTimeout(nudgeTimerRef.current)

    nudgeDelayTimerRef.current = setTimeout(() => {
      if (!takeFeedbackNudge(messageId)) return
      setNudge(true)
      nudgeTimerRef.current = setTimeout(() => setNudge(false), NUDGE_MS)
    }, NUDGE_DELAY_MS)

    return () => {
      if (nudgeDelayTimerRef.current) clearTimeout(nudgeDelayTimerRef.current)
      if (nudgeTimerRef.current) clearTimeout(nudgeTimerRef.current)
    }
  }, [alwaysVisible, isRated, messageId])

  const playClickPop = React.useCallback((rating: FeedbackRating) => {
    setClickPop(rating)
    if (popTimerRef.current) clearTimeout(popTimerRef.current)
    popTimerRef.current = setTimeout(() => setClickPop(null), 450)
  }, [])

  const handleClick = React.useCallback(
    async (rating: FeedbackRating) => {
      if (nudgeDelayTimerRef.current) clearTimeout(nudgeDelayTimerRef.current)
      if (nudgeTimerRef.current) clearTimeout(nudgeTimerRef.current)
      setNudge(false)
      playClickPop(rating)
      if (currentRating === rating) {
        await removeFeedback(sessionId, messageId)
      } else {
        await setFeedback(sessionId, messageId, rating)
      }
    },
    [currentRating, sessionId, messageId, setFeedback, removeFeedback, playClickPop],
  )

  return (
    <div
      className={cn(
        'inline-flex items-center gap-0.5 transition-opacity duration-200',
        alwaysVisible || isRated ? 'opacity-100' : 'opacity-0 group-hover/msg:opacity-100',
      )}
    >
      <button
        type="button"
        onClick={() => void handleClick('positive')}
        aria-pressed={currentRating === 'positive'}
        aria-label={t('chat.feedback.goodResponse')}
        title={t('chat.feedback.goodResponse')}
        className={cn(
          feedbackBtnBase,
          currentRating === 'positive'
            ? 'text-[#2eb872] hover:text-[#2eb872]'
            : 'text-muted-foreground/50 hover:text-ink-2',
          clickPop === 'positive' && 'message-feedback-click-pop',
          nudge && !isRated && 'message-feedback-nudge',
        )}
      >
        <ThumbsUp className="h-3.5 w-3.5" strokeWidth={2} />
      </button>
      <button
        type="button"
        onClick={() => void handleClick('negative')}
        aria-pressed={currentRating === 'negative'}
        aria-label={t('chat.feedback.poorResponse')}
        title={t('chat.feedback.poorResponse')}
        className={cn(
          feedbackBtnBase,
          currentRating === 'negative'
            ? 'text-red-500 hover:text-red-500'
            : 'text-muted-foreground/50 hover:text-ink-2',
          clickPop === 'negative' && 'message-feedback-click-pop',
          nudge && !isRated && 'message-feedback-nudge-delay',
        )}
      >
        <ThumbsDown className="h-3.5 w-3.5" strokeWidth={2} />
      </button>
    </div>
  )
}
