import { toast } from 'sonner'
import i18n from '@/lib/i18n'
import { useCurrentTeamStore } from '@/stores/current-team'
import { permissionsForRoles } from '@/lib/team/team-permissions'
import { notificationService } from '@/lib/ui/notification-service'
import { creditsToPoints, DEFAULT_LOW_BALANCE_POINTS } from '@/lib/ui/credit-points'
import { useUIStore } from '@/stores/ui'

const shownEpisodes = new Set<string>()

function callerCanManageTeam(): boolean {
  const member = useCurrentTeamStore.getState().currentMember
  if (member?.roles != null && member.roles.length > 0) {
    return permissionsForRoles(member.roles).canManageTeam
  }
  return permissionsForRoles(member?.role ? [{ code: member.role }] : null).canManageTeam
}

/**
 * In-app + OS prompt for a low-balance inbox hint. Ordinary members never
 * reach this path from the server; the role check is a second gate in case a
 * stale client is still subscribed after a demotion.
 */
export async function noteLowBalanceAlert(input: {
  teamId: string
  balanceCredits?: number
  thresholdCredits?: number
  ts?: number
}): Promise<void> {
  if (!callerCanManageTeam()) return
  const episode = `${input.teamId}:${input.ts ?? input.balanceCredits ?? ''}`
  if (shownEpisodes.has(episode)) return
  shownEpisodes.add(episode)

  const points = typeof input.balanceCredits === 'number'
    ? Math.max(0, Math.floor(creditsToPoints(input.balanceCredits)))
    : null
  const thresholdPoints = typeof input.thresholdCredits === 'number'
    ? Math.round(creditsToPoints(input.thresholdCredits))
    : DEFAULT_LOW_BALANCE_POINTS

  const title = i18n.t('settings.billing.lowBalanceAlertTitle', 'Team credits are running low')
  const body = points === null
    ? i18n.t(
        'settings.billing.lowBalanceAlertBody',
        'Available balance is below {{threshold}} points. Add credits so the team can keep using AI.',
        { threshold: thresholdPoints },
      )
    : i18n.t(
        'settings.billing.lowBalanceAlertBodyWithBalance',
        'Available balance is {{points}} points, below {{threshold}}. Add credits so the team can keep using AI.',
        { points, threshold: thresholdPoints },
      )

  toast.warning(title, {
    description: body,
    action: {
      label: i18n.t('settings.billing.lowBalanceAlertAction', 'Open billing'),
      onClick: () => useUIStore.getState().openSettings?.('billing'),
    },
  })

  await notificationService.send(
    'action_required',
    title,
    body,
    `low-balance:${input.teamId}`,
    () => useUIStore.getState().openSettings?.('billing'),
  )
}

/** Test hook: forget which episodes this window already showed. */
export function resetLowBalanceAlertForTests(): void {
  shownEpisodes.clear()
}
