import { useTranslation } from 'react-i18next'
import { Clock, HelpCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { SessionListActivity } from '@/lib/session/session-list-activity'

type TranslateFn = (
  key: string,
  defaultValue: string,
  options?: Record<string, unknown>,
) => string

export interface ActivityParticipantHint {
  actorId: string
  displayName: string
}

/**
 * Human-readable single-line summary for an active session.
 * Used in the session preview slot, tooltips, aria-labels, and SessionDetailDialog.
 */
export function formatSessionActivitySummary(
  activity: SessionListActivity,
  t: TranslateFn,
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

/** Corner emerald dot for the kind switcher trigger when another bucket has active work. */
export function KindActiveDot({
  'data-testid': testId,
}: {
  'data-testid'?: string
}) {
  return (
    <span
      className="pointer-events-none absolute right-0 top-0 h-[7px] w-[7px] translate-x-[35%] -translate-y-[35%] rounded-full bg-[#2eb872] ring-1 ring-background dark:bg-emerald-400"
      aria-hidden
      data-testid={testId}
    />
  )
}

/**
 * Compact 18px activity indicator in the session title row (does not add row height).
 */
export function SessionActivityBadge({
  activity,
  participants,
  className,
}: {
  activity?: SessionListActivity
  participants?: readonly ActivityParticipantHint[]
  className?: string
}) {
  const { t } = useTranslation()
  if (!activity) return null

  const label = formatSessionActivitySummary(
    activity,
    (key, fallback, options) => (options ? t(key, fallback, options) : t(key, fallback)),
    participants,
  )

  if (activity.state === 'running') {
    return (
      <span
        className={cn(
          'mr-1 inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center',
          className,
        )}
        title={label}
        aria-label={label}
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
      aria-label={label}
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
