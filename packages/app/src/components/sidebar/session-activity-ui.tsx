import { useTranslation } from 'react-i18next'
import { Clock, HelpCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import type {
  KindActivityCounts,
  SessionListActivity,
} from '@/lib/session/session-list-activity'

export type ActivityTranslateFn = (
  key: string,
  defaultValue: string,
  options?: Record<string, unknown>,
) => string

export interface ActivityParticipantHint {
  actorId: string
  displayName: string
}

/**
 * Wrap i18next's `t` (or lightweight test mocks `(key, fallback) => fallback`)
 * into a uniform translator for session activity labels.
 */
export function adaptActivityTranslator(
  t: (...args: any[]) => unknown,
): ActivityTranslateFn {
  return (key, fallback, options) =>
    String(options ? t(key, fallback, options) : t(key, fallback))
}

/**
 * Human-readable single-line summary for an active session.
 * Used in the session preview slot, tooltips, aria-labels, and SessionDetailDialog.
 */
export function formatSessionActivitySummary(
  activity: SessionListActivity,
  t: ActivityTranslateFn,
  participants?: readonly ActivityParticipantHint[],
): string {
  if (activity.state === 'waiting') {
    if (activity.kind === 'question') {
      if ((activity.count ?? 1) > 1) {
        return t(
          'sidebar.activityAwaitingQuestions',
          '{{count}} questions waiting for your answer',
          { count: activity.count },
        )
      }
      return t('sidebar.activityAwaitingQuestion', 'Waiting for your answer')
    }
    return t('sidebar.activityRetrying', 'Waiting to retry…')
  }

  switch (activity.phase) {
    case 'tool':
      if (activity.toolName) {
        return t('sidebar.activityUsingTool', 'Running {{tool}}…', {
          tool: activity.toolName,
        })
      }
      return t('sidebar.activityAgentWorking', 'Agent is working…')
    case 'starting':
      return t('sidebar.activityStarting', 'Starting…')
    case 'thinking':
      return t('sidebar.activityThinking', 'Thinking…')
    case 'responding':
      return t('sidebar.activityResponding', 'Responding…')
    default: {
      const actorIds = activity.actorIds ?? []
      if (actorIds.length > 1) {
        return t('sidebar.activityMultipleAgents', '{{count}} agents working…', {
          count: actorIds.length,
        })
      }
      if (actorIds.length === 1 && participants?.length) {
        const match = participants.find((p) => p.actorId === actorIds[0])
        const name = match?.displayName?.trim()
        if (name) {
          return t('sidebar.activityAgentWorkingNamed', '{{name}} is working…', {
            name,
          })
        }
      }
      return t('sidebar.activityAgentWorking', 'Agent is working…')
    }
  }
}

/** Subtle surface tint for non-active session rows with live activity. */
export function sessionActivityRowTintClass(
  activity?: SessionListActivity,
): string | undefined {
  if (!activity) return undefined
  if (activity.state === 'running') {
    return 'bg-[#2eb872]/[0.045] hover:bg-[#2eb872]/[0.08] dark:bg-emerald-400/[0.06] dark:hover:bg-emerald-400/[0.1]'
  }
  if (activity.kind === 'question') {
    return 'bg-indigo-500/[0.045] hover:bg-indigo-500/[0.08] dark:bg-indigo-400/[0.07] dark:hover:bg-indigo-400/[0.11]'
  }
  return 'bg-amber-500/[0.045] hover:bg-amber-500/[0.08] dark:bg-amber-400/[0.07] dark:hover:bg-amber-400/[0.11]'
}

/** Text style for the live status summary line. */
export function sessionActivitySummaryClass(
  activity?: SessionListActivity,
): string {
  if (activity?.state === 'waiting') {
    return activity.kind === 'question'
      ? 'text-indigo-600 dark:text-indigo-400'
      : 'text-amber-700 dark:text-amber-400'
  }
  return 'shimmer-text'
}

/** Breathing emerald dot for live running agent activity. */
export function SessionActivityPulseDot({
  size = 'md',
  className,
}: {
  size?: 'sm' | 'md'
  className?: string
}) {
  const outer = size === 'sm' ? 'h-2 w-2' : 'h-2.5 w-2.5'
  const inner = size === 'sm' ? 'h-1.5 w-1.5' : 'h-[7px] w-[7px]'
  return (
    <span
      className={cn('relative inline-flex shrink-0 items-center justify-center', outer, className)}
      aria-hidden
    >
      <span className="absolute inset-0 rounded-full bg-[#2eb872]/45 motion-safe:animate-ping dark:bg-emerald-400/40" />
      <span className={cn('relative rounded-full bg-[#2eb872] dark:bg-emerald-400', inner)} />
    </span>
  )
}

export type ActiveDotVariant = 'running' | 'question' | 'retry'

/** Corner dot on the kind switcher trigger when another bucket has active work. */
export function KindActiveDot({
  variant = 'running',
  'data-testid': testId,
}: {
  variant?: ActiveDotVariant
  'data-testid'?: string
}) {
  const tone =
    variant === 'question'
      ? 'bg-indigo-500 dark:bg-indigo-400'
      : variant === 'retry'
        ? 'bg-amber-500 dark:bg-amber-400'
        : 'bg-[#2eb872] dark:bg-emerald-400'
  return (
    <span
      className={cn(
        'pointer-events-none absolute right-0 top-0 h-[7px] w-[7px] translate-x-[35%] -translate-y-[35%] rounded-full ring-1 ring-background',
        tone,
      )}
      aria-hidden
      data-testid={testId}
      data-variant={variant}
    />
  )
}

/** Compact activity count pill inside the session kind dropdown menu. */
export function KindActivityBadge({
  counts,
  'data-testid': testId,
}: {
  counts: KindActivityCounts
  'data-testid'?: string
}) {
  const { t } = useTranslation()
  const total = counts.running + counts.question + counts.retry
  if (total === 0) return null

  const waiting = counts.question + counts.retry
  const label =
    counts.running > 0 && waiting > 0
      ? t('sidebar.mixedActiveSessionsCount', '{{running}} running · {{waiting}} waiting', {
          running: counts.running,
          waiting,
        })
      : counts.running > 0
        ? t('sidebar.activeSessionsCount', '{{count}} running', { count: counts.running })
        : counts.question > 0
          ? t('sidebar.waitingSessionsCount', '{{count}} awaiting answer', { count: counts.question })
          : t('sidebar.retryingSessionsCount', '{{count}} waiting to retry', { count: counts.retry })

  if (counts.running > 0) {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full bg-[#2eb872]/12 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold leading-none text-[#1e8e55] dark:bg-emerald-400/15 dark:text-emerald-300"
        data-testid={testId}
        data-variant="running"
        aria-label={label}
        title={label}
      >
        <SessionActivityPulseDot size="sm" />
        <span>{total}</span>
      </span>
    )
  }

  const isQuestion = counts.question > 0
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[10.5px] font-semibold leading-none',
        isQuestion
          ? 'bg-indigo-500/12 text-indigo-600 dark:bg-indigo-400/15 dark:text-indigo-300'
          : 'bg-amber-500/12 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300',
      )}
      data-testid={testId}
      data-variant={isQuestion ? 'question' : 'retry'}
      aria-label={label}
      title={label}
    >
      {isQuestion ? (
        <HelpCircle className="h-2.5 w-2.5" strokeWidth={2.5} aria-hidden />
      ) : (
        <Clock className="h-2.5 w-2.5" strokeWidth={2.5} aria-hidden />
      )}
      <span>{total}</span>
    </span>
  )
}

/**
 * Compact 18px activity indicator in the session title row (does not add row height).
 * Set `decorative` when the surrounding row already renders the activity summary text
 * so screen readers do not announce the same status twice.
 */
export function SessionActivityBadge({
  activity,
  participants,
  decorative = false,
  className,
}: {
  activity?: SessionListActivity
  participants?: readonly ActivityParticipantHint[]
  decorative?: boolean
  className?: string
}) {
  const { t } = useTranslation()
  if (!activity) return null

  const label = formatSessionActivitySummary(
    activity,
    adaptActivityTranslator(t),
    participants,
  )
  const a11yProps = decorative
    ? { 'aria-hidden': true as const }
    : { role: 'img' as const, 'aria-label': label }

  if (activity.state === 'running') {
    return (
      <span
        className={cn(
          'mr-1 inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center',
          className,
        )}
        title={label}
        {...a11yProps}
        data-testid="v2-session-activity-badge"
        data-kind="streaming"
        data-phase={activity.phase ?? 'working'}
      >
        <SessionActivityPulseDot size="md" />
      </span>
    )
  }

  const isQuestion = activity.kind === 'question'
  return (
    <span
      className={cn(
        'mr-1 inline-grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full border',
        isQuestion
          ? 'border-indigo-500/25 bg-indigo-500/12 text-indigo-600 dark:border-indigo-400/30 dark:bg-indigo-400/15 dark:text-indigo-300'
          : 'border-amber-500/25 bg-amber-500/12 text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300',
        className,
      )}
      title={label}
      {...a11yProps}
      data-testid="v2-session-activity-badge"
      data-kind={activity.kind}
    >
      {isQuestion ? (
        <HelpCircle className="h-3 w-3" strokeWidth={2.5} aria-hidden />
      ) : (
        <Clock className="h-3 w-3" strokeWidth={2.5} aria-hidden />
      )}
    </span>
  )
}
